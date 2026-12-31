import { Script } from 'node:vm';
import { SCENE_COMPOSITION_ID, SCENE_FPS } from './sceneTemplates';

/**
 * A scene the director wrote for one shot. These rules keep it to its own copied assets and to motion that can be
 * seeked, and turn mistakes into messages the director can act on. A script can hide a request from them, so the
 * network itself is closed by offlineLaunch.ts and the content policy below.
 */
export interface AuthoredScene {
  /** Markup inside the shot's full-frame container. */
  html: string;
  css: string;
  /** Adds tweens to `tl`, the shot's one paused GSAP timeline. */
  script: string;
}

/** A look's own styles and drawing code, written by us and loaded ahead of the director's. */
export interface SceneLook {
  css: string;
  /** A function body that may use tl and shotFrame; what it returns is `look` in the director's script. */
  script: string;
  /** How long its transition may cover the picture at each end of a shot. */
  handoverSeconds: number;
}

export const SCENE_PART_MAX_CHARS = 30_000;
/** The folder beside index.html that holds the copied project files. */
export const SCENE_ASSETS_DIR = 'assets';
export const SCENE_GSAP_FILE = 'gsap.min.js';

const BLOCKED_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'link',
  'meta',
  'base',
  'audio',
  'video',
  'source',
  'track',
  'form',
  'template',
  'html',
  'head',
  'body',
]);
const REFERENCE_ATTRIBUTES = new Set([
  'src',
  'href',
  'xlink:href',
  'poster',
  'data',
  'action',
  'formaction',
  'background',
  'ping',
]);
const TAG = /<\/?([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const SVG_NAMESPACE = /http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink)/g;
const ANY_URL = /[a-z][a-z0-9+.-]*:\/\//i;

const SCRIPT_RULES: readonly (readonly [RegExp, string])[] = [
  [
    /\b(?:fetch|importScripts|sendBeacon|eval|Function)\s*\(|\b(?:XMLHttpRequest|WebSocket|WebTransport|EventSource|RTCPeerConnection|SharedWorker|Worker)\b|\bimport\s*(?:\(|[{*'"])/,
    'it may not load anything or run code from text; use the copied assets in the markup',
  ],
  [
    /createElement(?:NS)?\s*\([^)]*['"`](?:script|iframe|video|audio|link|object|embed)['"`]/i,
    'it may not create script, frame or media elements',
  ],
  [
    /\bdocument\.write|\bwindow\.open\b|\b(?:window|document|self)\.location\b|\blocation\s*[.=]/,
    'it may not navigate',
  ],
  [
    /\b(?:setTimeout|setInterval|requestAnimationFrame)\b|\bDate\s*\.\s*now\b|\bnew\s+Date\b|\bperformance\s*\.\s*now\b|\bMath\s*\.\s*random\b/,
    'every frame must depend only on the timeline: put all motion on tl, with no timers, clocks or Math.random',
  ],
  [/__timelines|\bgsap\s*\.\s*timeline\b/, 'the timeline tl already exists and is registered for you; only add to it'],
];

function isOwnReference(value: string, assets: ReadonlySet<string>): boolean {
  const reference = value.trim();
  if (/^#[\w-]+$/.test(reference)) return true;
  const prefix = `${SCENE_ASSETS_DIR}/`;
  return reference.startsWith(prefix) && assets.has(reference.slice(prefix.length));
}

function cssProblems(css: string, assets: ReadonlySet<string>, where: string): string[] {
  const found: string[] = [];
  if (css.includes('</') || css.includes('<!')) found.push(`${where}: "</" is not allowed.`);
  if (/@import\b/i.test(css)) found.push(`${where}: @import is not allowed.`);
  if (/\b(?:image-set|src)\s*\(/i.test(css)) found.push(`${where}: image-set() and src() are not allowed; use url().`);
  // Outside a string an escape can only spell a name another way, such as url.
  if (css.replace(/"[^"]*"|'[^']*'/g, '').includes('\\')) found.push(`${where}: a "\\" outside quotes is not allowed.`);
  for (const match of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))/gi)) {
    const value = match[1] ?? match[2] ?? match[3] ?? '';
    if (!isOwnReference(value, assets)) {
      found.push(`${where}: url(${value.slice(0, 80)}) is not one of this scene's assets.`);
    }
  }
  return found;
}

function htmlProblems(html: string, assets: ReadonlySet<string>): string[] {
  const found: string[] = [];
  if (html.includes('<!') || html.includes('<?')) found.push('html: a comment or declaration is not allowed.');
  for (const [, name, rest] of html.matchAll(TAG)) {
    const tag = name!.toLowerCase();
    if (BLOCKED_TAGS.has(tag)) {
      found.push(`html: <${tag}> is not allowed.`);
      continue;
    }
    for (const [, key, double, single, bare] of rest!.matchAll(ATTRIBUTE)) {
      const attribute = key!.toLowerCase();
      const value = double ?? single ?? bare ?? '';
      if (attribute.startsWith('on')) found.push(`html: the ${attribute} attribute is not allowed.`);
      else if (attribute === 'srcset') found.push('html: srcset is not allowed; use src.');
      else if (/^data-(?:composition|start$|duration$|width$|height$|fps$)/.test(attribute)) {
        found.push(`html: ${attribute} is set by the shot's own page and is not allowed.`);
      } else if (attribute === 'id' && /^(?:root|scene)$/.test(value)) {
        found.push(`html: the id "${value}" belongs to the shot's own page; pick another.`);
      } else if (attribute === 'style') found.push(...cssProblems(value, assets, 'html style'));
      else if (REFERENCE_ATTRIBUTES.has(attribute) && !isOwnReference(value, assets)) {
        found.push(`html: ${attribute}="${value.slice(0, 80)}" is not one of this scene's assets.`);
      }
    }
  }
  if (/<\/?[a-z]/i.test(html.replace(TAG, ''))) found.push('html: a tag is never closed with ">".');
  return found;
}

/** What a scene's script reads to lay itself out for the size being rendered. */
interface ShotFrame {
  aspectRatio: string;
  width: number;
  height: number;
  /** px at the bottom that the captions cover. */
  captionSpace: number;
}

const lookScript = (look: SceneLook | undefined): string =>
  look ? `const look = (() => {\n${look.script}\n})();\n` : '';

const timelineBody = (script: string, look?: SceneLook): string =>
  `const tl = gsap.timeline({ paused: true });\n${lookScript(look)}${script}\nwindow.__timelines['${SCENE_COMPOSITION_ID}'] = tl;`;

// An existing scene may already have a local variable named shotFrame.
const timelineScript = (script: string, frame: ShotFrame, look?: SceneLook): string =>
  `((shotFrame) => { {\n${timelineBody(script, look)}\n} })(${JSON.stringify(frame)});`;

function scriptProblems(script: string, look?: SceneLook): string[] {
  const found = SCRIPT_RULES.filter(([rule]) => rule.test(script)).map(([, message]) => `script: ${message}.`);
  if (/<\/script|<!--/i.test(script)) found.push('script: "</script" and "<!--" are not allowed.');
  try {
    // Compiled only, never run here.
    new Script(timelineBody(script, look));
  } catch (error) {
    found.push(`script: it does not parse: ${error instanceof Error ? error.message : String(error)}.`);
  }
  return found;
}

/** What must change before the scene may be rendered; empty when it may. `assets` are the copied files' names. */
export function sceneProblems(
  scene: AuthoredScene,
  assets: readonly string[],
  sharedCss = '',
  look?: SceneLook
): string[] {
  const parts = { html: scene.html, css: scene.css, script: scene.script, sharedCss };
  const oversized = Object.entries(parts).filter(([, text]) => text.length > SCENE_PART_MAX_CHARS);
  if (oversized.length) return oversized.map(([name]) => `${name}: longer than ${SCENE_PART_MAX_CHARS} characters.`);
  if (!scene.html.trim()) return ['html: it is empty.'];
  const known = new Set(assets);
  const found = [
    ...htmlProblems(scene.html, known),
    ...cssProblems(scene.css, known, 'css'),
    ...cssProblems(sharedCss, known, 'sharedCss'),
    ...scriptProblems(scene.script, look),
  ];
  for (const [name, text] of Object.entries(parts)) {
    if (ANY_URL.test(text.replace(SVG_NAMESPACE, ''))) {
      found.push(`${name}: a full URL is not allowed; write a web address on screen without its scheme.`);
    }
  }
  for (const [, file] of scene.script.matchAll(new RegExp(`${SCENE_ASSETS_DIR}/([\\w.-]+)`, 'g'))) {
    if (!known.has(file!)) found.push(`script: ${SCENE_ASSETS_DIR}/${file} is not one of this scene's assets.`);
  }
  return [...new Set(found)];
}

// worker-src: HyperFrames captures frames through a blob worker and waits 30 s for it when it is blocked.
const CONTENT_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  'worker-src blob:',
].join('; ');

/** The page for a scene that sceneProblems passed. */
export function buildAuthoredHtml(input: {
  scene: AuthoredScene;
  sharedCss: string;
  size: { width: number; height: number };
  durationSeconds: number;
  aspectRatio?: string;
  captionFraction?: number;
  look?: SceneLook;
}): string {
  const { scene, sharedCss, size, aspectRatio = '', look } = input;
  const captionSpace = Math.round(size.height * (input.captionFraction ?? 0));
  const seconds = Number(input.durationSeconds.toFixed(3));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${CONTENT_POLICY}" />
<meta name="viewport" content="width=${size.width}, height=${size.height}" />
<title>Shot</title>
<script src="${SCENE_ASSETS_DIR}/${SCENE_GSAP_FILE}"></script>
<style>
* { box-sizing: border-box; }
html, body { margin: 0; }
#root { position: relative; width: 100%; height: 100%; overflow: hidden; }
#scene { position: absolute; inset: 0; overflow: hidden; --caption-space: ${captionSpace}px; }
${look ? `${look.css}\n` : ''}${sharedCss}
${scene.css}
</style>
</head>
<body>
<div id="root" data-composition-id="${SCENE_COMPOSITION_ID}" data-start="0" data-width="${size.width}" data-height="${size.height}" data-duration="${seconds}" data-fps="${SCENE_FPS}">
<section id="scene" class="clip" data-aspect="${aspectRatio}" data-start="0" data-duration="${seconds}" data-track-index="0">
${scene.html}
</section>
</div>
<script>
${timelineScript(scene.script, { aspectRatio, ...size, captionSpace }, look)}
</script>
</body>
</html>
`;
}
