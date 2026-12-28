import {
  cssFontStack,
  escapeHtml,
  mixHex,
  overlayPalette,
  sceneContrast,
  scenePalette,
  sceneStat,
  PAGE_VIEWPORT_SCALE,
  type ScenePalette,
  type SceneTemplate,
  type SceneWords,
} from './sceneStyle';
import { focusArea, type ScreenPixels } from './screenFocus';

export const SCENE_COMPOSITION_ID = 'scene';
export const SCENE_FPS = 30;
/** Every entrance has finished and no exit has started by this point of a scene. */
export const SCENE_SNAPSHOT_FRACTION = 0.6;
/** The bottom of the frame kept free of scene text, for Studio's captions, when the shot's own need is not known. */
export const CAPTION_SAFE_FRACTION = 0.22;
const SAFE_TOP = 0.07;
const SAFE_SIDE = 0.07;

export type SceneLayout = SceneTemplate | 'image-overlay';

export interface SceneInput {
  template: SceneTemplate;
  words: SceneWords;
  colors: readonly string[];
  /** The main colour of the shot's own image, the background when there are no brand colours. */
  imageColor?: string;
  fontFamily?: string;
  /** File names relative to the composition directory. */
  logoFile?: string;
  /** A key frame made elsewhere (an upload, a credits image): animated under a text layer instead of a scene. */
  imageFile?: string;
  /** A product screenshot the product-screen template frames in an app window. */
  screenFile?: string;
  /** The screenshot's own size, so the window first shows it whole. */
  screenSize?: { width: number; height: number };
  /** The screenshot is a capture of the project's own page, whose layout width is known. */
  screenIsPage?: boolean;
  /** The screenshot decoded small, to find the area worth moving in on. */
  screenPixels?: ScreenPixels;
  size: { width: number; height: number };
  /** The bottom of the frame this shot's caption covers (captionSpace.ts). */
  captionFraction?: number;
  durationSeconds: number;
}

const statInWords = (words: SceneWords) => sceneStat(words.headline) ?? sceneStat(words.body ?? '');

/** The layout actually drawn: a template whose words do not fit it falls back to the kinetic headline. */
export function sceneLayout(input: Pick<SceneInput, 'template' | 'words' | 'imageFile' | 'screenFile'>): SceneLayout {
  if (input.imageFile) return 'image-overlay';
  if (input.template === 'product-screen' && !input.screenFile) return 'statement';
  if (input.template === 'stat-count' && !statInWords(input.words)) return 'kinetic-headline';
  if (input.template === 'problem-solution' && !sceneContrast(input.words)) return 'kinetic-headline';
  return input.template;
}

const sec = (n: number) => `${Number(Math.max(0, n).toFixed(3))}s`;
const pct = (fraction: number) => `${Number((fraction * 100).toFixed(3))}%`;
const px = (n: number) => `${Math.round(n)}px`;

interface Ctx {
  words: SceneWords;
  p: ScenePalette;
  w: number;
  h: number;
  short: number;
  portrait: boolean;
  captions: number;
  safeW: number;
  safeH: number;
  d: number;
  enterDur: number;
  exitAt: number;
  exitDur: number;
  /** Entrance start at fraction `f` of the entrance window. */
  t(f: number): number;
  logoFile?: string;
  imageFile?: string;
  screenFile?: string;
  showcase?: Showcase;
}

function makeCtx(input: SceneInput, p: ScenePalette): Ctx {
  const { width: w, height: h } = input.size;
  const d = input.durationSeconds;
  const captions = input.captionFraction ?? CAPTION_SAFE_FRACTION;
  const lead = Math.min(0.1, d * 0.04);
  const window = Math.min(1.8, d * 0.36);
  const exitDur = Math.min(0.5, d * 0.12);
  return {
    words: input.words,
    p,
    w,
    h,
    short: Math.min(w, h),
    portrait: h > w,
    captions,
    safeW: w * (1 - 2 * SAFE_SIDE),
    safeH: h * (1 - SAFE_TOP - captions),
    d,
    enterDur: Math.min(0.7, d * 0.18),
    exitAt: d - exitDur - Math.min(0.15, d * 0.03),
    exitDur,
    t: f => lead + window * Math.min(1, Math.max(0, f)),
    ...(input.logoFile && { logoFile: input.logoFile }),
    ...(input.imageFile && { imageFile: input.imageFile }),
    ...(input.screenFile && { screenFile: input.screenFile }),
  };
}

// Literal curves: with var() in the shorthand, HyperFrames' CSS adapter seeks the animation to the wrong time and
// the layer renders blank after the first frame.
const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
const EASE_IN = 'cubic-bezier(0.7, 0, 0.84, 0)';

/** One finite animation: name duration easing delay count fill. */
const anim = (name: string, dur: number, delay: number, fill = 'both', ease = EASE) =>
  `${name} ${sec(dur)} ${ease} ${sec(delay)} 1 ${fill}`;
const enter = (c: Ctx, name: string, delay: number, dur = c.enterDur) => `animation: ${anim(name, dur, delay)};`;
const exit = (c: Ctx, early = 0) => `animation: ${anim('scene-out', c.exitDur, c.exitAt - early, 'both', EASE_IN)};`;

const headlinePx = (text: string, short: number, scale = 1) => {
  const n = text.length;
  const f = n <= 14 ? 0.15 : n <= 28 ? 0.115 : n <= 48 ? 0.088 : n <= 80 ? 0.068 : 0.054;
  return Math.round(short * f * scale);
};

function kinetic(c: Ctx, text: string, from: number, to: number, highlight = true): string {
  const words = text.split(/\s+/).filter(Boolean);
  let hi = -1;
  if (highlight && words.length > 1) {
    hi = words.reduce((best, word, i) => (word.length > words[best].length ? i : best), 0);
  }
  return words
    .map((word, i) => {
      const at = c.t(words.length > 1 ? from + ((to - from) * i) / (words.length - 1) : from);
      return `<span class="w${i === hi ? ' hi' : ''}" style="${enter(c, 'word-up', at)}">${escapeHtml(word)}</span>`;
    })
    .join(' ');
}

const bodyHtml = (c: Ctx, text: string | undefined, f: number, size: number) =>
  text ? `\n<p class="body" style="font-size: ${px(size)}; ${enter(c, 'rise', c.t(f))}">${escapeHtml(text)}</p>` : '';

const bar = (c: Ctx, f: number) => `<div class="bar" style="${enter(c, 'grow-x', c.t(f))}"></div>`;

function kineticHeadline(c: Ctx): string {
  const { headline, body } = c.words;
  const type = copySizes(c, headline, body, c.safeW, c.safeH - c.short * 0.09, 1.05);
  return `<div class="safe center"><div class="stage" style="${exit(c)}">
<div class="ring" style="${enter(c, 'spin-in', c.t(0), c.enterDur * 1.4)}"></div>
${bar(c, 0.05)}
<h1 class="headline" style="font-size: ${px(type.heading)}">${kinetic(c, headline, 0.15, 0.75)}</h1>${bodyHtml(c, body, 1, type.body)}
</div></div>`;
}

function odometer(c: Ctx, text: string): string {
  const digits = [...text].filter(ch => /\d/.test(ch)).length;
  const rollDur = Math.min(1.4, c.d * 0.3);
  const staggerBudget = c.d * SCENE_SNAPSHOT_FRACTION - c.t(0) - rollDur;
  const step = Math.min(0.05, c.d * 0.02, staggerBudget / Math.max(1, digits - 1));
  let column = 0;
  return [...text]
    .map(ch => {
      if (!/\d/.test(ch)) return `<span class="glyph">${escapeHtml(ch)}</span>`;
      const target = Number(ch);
      const reel = [...Array(10).keys(), ...Array(target + 1).keys()].map(n => `<span>${n}</span>`).join('');
      const delay = c.t(0) + step * (digits - 1 - column++);
      return `<span class="roll"><span class="reel" style="animation: ${anim(`roll-${target}`, rollDur, delay)};">${reel}</span></span>`;
    })
    .join('');
}

function statCount(c: Ctx): string {
  const headlineStat = sceneStat(c.words.headline);
  const stat = headlineStat ?? sceneStat(c.words.body ?? '');
  if (!stat) return kineticHeadline(c);
  const rest = headlineStat
    ? `${c.words.headline.slice(0, stat.index)} ${c.words.headline.slice(stat.index + stat.match.length)}`
        .replace(/\s+/g, ' ')
        .replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, '')
    : c.words.headline;
  const label = rest || c.words.body || '';
  const body = rest ? c.words.body : undefined;
  const n = stat.match.length;
  const size = Math.min(c.short * (n <= 3 ? 0.32 : n <= 5 ? 0.26 : 0.2), (c.safeW * 0.9) / (n * 0.62));
  const type = copySizes(c, label, body, c.safeW, c.safeH - size - c.short * 0.12, 0.7);
  return `<div class="safe center"><div class="stage" style="${exit(c)}">
<div class="stat" style="font-size: ${px(size)}">${odometer(c, stat.match)}</div>
<div class="meter"><div class="meter-fill" style="${enter(c, 'grow-x', c.t(0.3), Math.min(1.2, c.d * 0.22))}"></div></div>
${label ? `<h1 class="headline" style="font-size: ${px(type.heading)}; ${enter(c, 'rise', c.t(0.65))}">${escapeHtml(label)}</h1>` : ''}${bodyHtml(c, body, 1, type.body)}
</div></div>`;
}

/** Large left-aligned copy and nothing else, for a feature with no screen to show. */
function statement(c: Ctx): string {
  const { headline, body } = c.words;
  const type = copySizes(c, headline, body, c.safeW, c.safeH - c.short * 0.09, 1.3);
  return `<div class="safe"><div class="copy" style="${exit(c)}">
${bar(c, 0)}
<h1 class="headline" style="font-size: ${px(type.heading)}">${kinetic(c, headline, 0.1, 0.75)}</h1>${bodyHtml(c, body, 1, type.body)}
</div></div>`;
}

// Bold glyphs average ~0.6em wide; the 0.82 margin absorbs ragged balanced lines.
const GLYPH_EM = 0.6;
const PANEL_LINE = 1.08;

/** Largest font size (px) at which `text` wraps inside a `width` x `height` box. */
export function fitTextPx(text: string, width: number, height: number, cap: number): number {
  const n = Math.max(1, text.length);
  const longest = Math.max(1, ...text.split(/\s+/).map(word => word.length));
  const byArea = Math.sqrt((width * height) / (n * GLYPH_EM * PANEL_LINE)) * 0.82;
  const byWord = width / (longest * GLYPH_EM);
  return Math.floor(Math.max(1, Math.min(cap, byArea, byWord)));
}

function copySizes(c: Ctx, headline: string, body: string | undefined, width: number, height: number, scale: number) {
  const headingHeight = body ? height * 0.55 : height;
  return {
    heading: fitTextPx(headline, width * 0.95, headingHeight, headlinePx(headline, c.short, scale)),
    body: body
      ? fitTextPx(body, Math.min(width, c.short * 1.18) * 0.95, (height - headingHeight) * 0.8, c.short * 0.042)
      : 0,
  };
}

/** Inner text box of one contrast panel; must stay in sync with the .vs, .panel and .arrow rules. */
function panelBox(c: Ctx): { width: number; height: number } {
  const s = c.short;
  const pad = s * 0.05;
  const between = s * 0.09 + 2 * s * 0.035;
  return c.portrait
    ? { width: c.safeW - 2 * pad, height: (c.safeH - between) / 2 - 2 * pad }
    : { width: (c.safeW - between) / 2 - 2 * pad, height: c.safeH - 2 * pad };
}

function problemSolution(c: Ctx): string {
  const pair = sceneContrast(c.words);
  if (!pair) return kineticHeadline(c);
  const { before, after } = pair;
  const box = panelBox(c);
  const size = (text: string) => fitTextPx(text, box.width, box.height, headlinePx(text, c.short, 0.62));
  return `<div class="safe"><div class="stage vs ${c.portrait ? 'col' : 'row'}" style="${exit(c)}">
<div class="panel before" style="${enter(c, 'slide-in', c.t(0))}">
<h2 class="struck" style="font-size: ${px(size(before))}">${escapeHtml(before)}<span class="strike-wrap"><span class="strike" style="${enter(c, 'grow-x', c.t(0.5))}"></span></span></h2>
</div>
<div class="arrow" style="${enter(c, 'pop', c.t(0.65))}"><div class="chev"></div></div>
<div class="panel after" style="${enter(c, 'wipe', c.t(0.75))}">
<h2 style="font-size: ${px(size(after))}">${escapeHtml(after)}</h2>
</div>
</div></div>`;
}

function endCard(c: Ctx): string {
  const { headline, body } = c.words;
  const type = copySizes(c, headline, body, c.safeW, c.safeH - c.short * 0.27, 0.9);
  const mark = c.logoFile
    ? `<img class="mark" src="${escapeHtml(c.logoFile)}" alt="" style="${enter(c, 'pop', c.t(0))}" />`
    : `<div class="mark mono" style="${enter(c, 'pop', c.t(0))}">${escapeHtml([...headline][0]?.toUpperCase() ?? '')}</div>`;
  const ripple = (i: number) =>
    `<div class="ripple" style="${enter(c, 'ripple', c.t(0.1 + i * 0.2), Math.min(1.6, c.d * 0.35))}"></div>`;
  const cta =
    body && body.length <= 60
      ? `\n<div class="cta" style="font-size: ${px(fitTextPx(body, c.safeW * 0.76, c.safeH * 0.16, c.short * 0.048))}; ${enter(c, 'pop', c.t(0.95))}">${escapeHtml(body)}</div>`
      : bodyHtml(c, body, 0.95, type.body);
  return `<div class="safe center"><div class="stage" style="${exit(c)}">
${ripple(0)}${ripple(1)}
${mark}
<h1 class="headline" style="font-size: ${px(type.heading)}">${kinetic(c, headline, 0.3, 0.7, false)}</h1>${cta}
</div></div>`;
}

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The product-screen layout in px: the window showing the whole screenshot, then moved in on `focus`. */
interface Showcase {
  stacked: boolean;
  top: number;
  gap: number;
  barH: number;
  edge: number;
  copy: { width: number; height: number };
  room: { width: number; height: number };
  image: { width: number; height: number };
  whole: Box;
  close: Box;
  focus: { x: number; y: number; scale: number };
}

const SHOWCASE_SIDE = 0.04;
/** Video px per screenshot CSS px on a 1080 px short side: 14 px interface text comes out at 22 px or more. */
const READABLE_SCALE = { stacked: 1.6, wide: 1.9 };
const MIN_MOVE = 1.2;
const MAX_MOVE = 3;

/** The width the screenshot was laid out at: big ones are taken for 2x captures, narrow ones for phones. */
function screenCssWidth(size: { width: number; height: number }): number {
  if (size.width / size.height < 0.75) return Math.min(size.width, 400);
  return size.width >= 2000 ? size.width / 2 : size.width;
}

function showcaseLayout(c: Ctx, input: Pick<SceneInput, 'screenSize' | 'screenIsPage' | 'screenPixels'>): Showcase {
  const stacked = c.h >= c.w * 0.9;
  const top = stacked ? SAFE_TOP : SHOWCASE_SIDE;
  const gap = c.short * 0.04;
  const barH = Math.round(c.short * 0.036);
  const edge = Math.max(2, Math.round(c.short * 0.003));
  const width = c.w * (1 - 2 * SHOWCASE_SIDE);
  const height = c.h * (1 - top - c.captions);
  const copy = stacked ? { width, height: height * 0.22 } : { width: width * 0.26, height };
  const room = stacked ? { width, height: height - copy.height - gap } : { width: width - copy.width - gap, height };

  const size = input.screenSize ?? { width: 1440, height: 900 };
  const aspect = size.width / size.height;
  const view = { width: room.width - 2 * edge, height: room.height - barH - 2 * edge };
  const imageWidth = Math.min(view.width, view.height * aspect);
  const image = { width: imageWidth, height: imageWidth / aspect };
  const readable = ((stacked ? READABLE_SCALE.stacked : READABLE_SCALE.wide) * c.short) / 1080;
  // A page capture's pixels follow the display's scale, so its width comes from the viewport's short side instead.
  const cssWidth = input.screenIsPage
    ? (c.short * PAGE_VIEWPORT_SCALE * size.width) / Math.min(size.width, size.height)
    : screenCssWidth(size);
  const scale = Math.min(MAX_MOVE, Math.max(MIN_MOVE, (readable * cssWidth) / image.width));
  const seen = {
    width: Math.min(view.width, image.width * scale),
    height: Math.min(view.height, image.height * scale),
  };
  const at = focusArea(input.screenPixels, {
    width: seen.width / (image.width * scale),
    height: seen.height / (image.height * scale),
  });
  const windowOf = (inner: { width: number; height: number }): Box => {
    const outer = { width: inner.width + 2 * edge, height: inner.height + barH + 2 * edge };
    return { left: (room.width - outer.width) / 2, top: (room.height - outer.height) / 2, ...outer };
  };
  return {
    stacked,
    top,
    gap,
    barH,
    edge,
    copy,
    room,
    image,
    whole: windowOf(image),
    close: windowOf(seen),
    focus: { x: at.x * image.width * scale, y: at.y * image.height * scale, scale },
  };
}

const EASE_MOVE = 'cubic-bezier(0.65, 0, 0.35, 1)';

/** Both run over the whole shot: the entire app until 34%, moved in by 56%, before the key frame is taken. */
function showcaseKeyframes({ whole, close, focus }: Showcase): string {
  const n = (value: number) => `${Number(value.toFixed(2))}px`;
  const box = (b: Box) => `left: ${n(b.left)}; top: ${n(b.top)}; width: ${n(b.width)}; height: ${n(b.height)};`;
  const move = `animation-timing-function: ${EASE_MOVE};`;
  return `@keyframes window-grow { 0%, 34% { ${box(whole)} ${move} } 56%, 100% { ${box(close)} } }
@keyframes ui-focus { 0%, 34% { transform: translate(0px, 0px) scale(1); ${move} } 56%, 100% { transform: translate(${n(-focus.x)}, ${n(-focus.y)}) scale(${Number(focus.scale.toFixed(4))}); } }
`;
}

/** The screenshot in an app window beside the copy (wide frames) or under it (square and tall ones). */
function productScreen(c: Ctx): string {
  if (!c.showcase) return statement(c);
  const { stacked, gap, barH, copy, room, image } = c.showcase;
  // The copy is centred, so the corner logo's height is kept free both above and below it.
  const logoRoom = c.logoFile && !stacked ? c.short * 0.18 : 0;
  const { headline, body } = c.words;
  const type = copySizes(c, headline, body, copy.width, copy.height - c.short * 0.06 - logoRoom, stacked ? 0.8 : 0.62);
  const screen = escapeHtml(c.screenFile ?? '');
  const dots = [0, 1, 2].map(() => '<span class="dot"></span>').join('');
  return `<div class="safe showcase ${stacked ? 'col' : 'row'}" style="gap: ${px(gap)};">
<div class="copy" style="${stacked ? `height: ${px(copy.height)}; ` : ''}${exit(c)}">
${bar(c, 0.35)}
<h1 class="headline" style="font-size: ${px(type.heading)}">${kinetic(c, headline, 0.4, 0.8)}</h1>${bodyHtml(c, body, 1, type.body)}
</div>
<div class="device-wrap" style="width: ${px(room.width)}; height: ${px(room.height)}; ${exit(c, 0.1)}">
<div class="device-frame" style="animation: ${anim('window-grow', c.d, 0, 'both', 'linear')};">
<div class="device" style="${enter(c, 'device-in', c.t(0), c.enterDur * 1.3)}">
<div class="device-bar" style="height: ${px(barH)};">${dots}</div>
<div class="viewport"><img src="${screen}" alt="" style="width: ${px(image.width)}; height: ${px(image.height)}; animation: ${anim('ui-focus', c.d, 0, 'both', 'linear')};" /></div>
</div>
</div>
</div>
</div>`;
}

function imageOverlay(c: Ctx): string {
  const image = escapeHtml(c.imageFile ?? '');
  const { headline, body } = c.words;
  const type = copySizes(c, headline, body, c.safeW, c.safeH - c.short * 0.09, 0.8);
  return `<div class="photo-bg"><img src="${image}" alt="" style="animation: ${anim('drift-a', c.d, 0, 'both', 'linear')};" /></div>
<div class="photo"><img src="${image}" alt="" style="animation: ${anim('slow-push', c.d, 0, 'both', 'linear')};" /></div>
<div class="scrim"></div>
<div class="corner" style="${enter(c, 'slide-in', c.t(0.1))}"></div>
<div class="safe top"><div class="stage" style="${exit(c)}">
${bar(c, 0)}${headline ? `\n<h1 class="headline" style="font-size: ${px(type.heading)}">${kinetic(c, headline, 0.15, 0.7)}</h1>` : ''}${bodyHtml(c, body, 0.95, type.body)}
</div></div>`;
}

const LAYOUTS: Record<SceneLayout, (c: Ctx) => string> = {
  'kinetic-headline': kineticHeadline,
  'stat-count': statCount,
  statement,
  'problem-solution': problemSolution,
  'end-card': endCard,
  'product-screen': productScreen,
  'image-overlay': imageOverlay,
};

function rollKeyframes(): string {
  return [...Array(10).keys()]
    .map(n => `@keyframes roll-${n} { from { transform: translateY(0); } to { transform: translateY(-${10 + n}em); } }`)
    .join('\n');
}

/**
 * One shot as a standalone, seek-safe HyperFrames composition: finite CSS keyframes only (no script, nothing
 * fetched), entrances staggered over the first ~60% and one exit at the end. Scene text stays above the bottom
 * `captionFraction` of the frame. data-no-timeline: no GSAP timeline is registered, so the renderer must not wait for one.
 */
export function buildSceneHtml(input: SceneInput): string {
  const layout = sceneLayout(input);
  const { width, height } = input.size;
  const seconds = Number(input.durationSeconds.toFixed(3));
  const overlay = layout === 'image-overlay';
  const base = scenePalette(input.colors, input.imageColor);
  const p = overlay ? overlayPalette(base) : base;
  const c = makeCtx({ ...input, durationSeconds: seconds }, p);
  const showcase = layout === 'product-screen' ? showcaseLayout(c, input) : undefined;
  if (showcase) c.showcase = showcase;
  const ink = p.ink;
  const shadow = overlay ? '0 0.04em 0.22em rgba(0, 0, 0, 0.28)' : 'none';
  const soft = mixHex(p.background, ink, 0.22);
  const logo =
    input.logoFile && layout !== 'end-card'
      ? `\n<img class="corner-logo${showcase && !showcase.stacked ? ' start' : ''}" src="${escapeHtml(input.logoFile)}" alt="" style="${enter(c, 'fade', c.t(0))}" />`
      : '';
  const s = c.short;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${width}, height=${height}" />
<title>Shot</title>
<style>
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body { width: ${width}px; height: ${height}px; overflow: hidden; background: ${p.background}; }
#root { position: relative; width: 100%; height: 100%; overflow: hidden; color: ${ink}; font-family: ${cssFontStack(input.fontFamily)}; background: ${p.background}; }
.clip { position: absolute; inset: 0; overflow: hidden; }
.photo-bg, .photo, .scrim { position: absolute; inset: 0; }
.safe { position: absolute; top: ${pct(SAFE_TOP)}; left: ${pct(SAFE_SIDE)}; right: ${pct(SAFE_SIDE)}; bottom: ${pct(c.captions)}; display: flex; }
.center { align-items: center; justify-content: center; text-align: center; }
.top { align-items: flex-start; }
.stage { position: relative; width: 100%; display: flex; flex-direction: column; gap: ${px(s * 0.03)}; isolation: isolate; }
.center .stage { align-items: center; }
.headline { font-weight: 800; line-height: 1.04; letter-spacing: -0.02em; text-wrap: balance; text-shadow: ${shadow}; overflow-wrap: anywhere; padding-bottom: 0.08em; max-width: 100%; }
.w { display: inline-block; max-width: 100%; }
.hi { background: ${p.accent}; color: ${p.accentInk}; padding: 0 0.16em; border-radius: 0.12em; text-shadow: none; }
.body { font-weight: 500; line-height: 1.3; text-wrap: pretty; max-width: min(100%, ${px(s * 1.18)}); overflow-wrap: anywhere; text-shadow: ${shadow}; }
.bar { display: block; width: ${px(s * 0.16)}; height: ${px(s * 0.016)}; border-radius: ${px(s * 0.008)}; background: ${p.accent}; transform-origin: left center; }
.center .bar { transform-origin: center; }
.ring { position: absolute; z-index: -1; left: 50%; top: 50%; width: ${px(s * 0.72)}; height: ${px(s * 0.72)}; margin: ${px(-s * 0.36)} 0 0 ${px(-s * 0.36)}; border-radius: 50%; border: ${px(s * 0.02)} solid ${soft}; border-top-color: ${p.accent}; }
.stat { font-weight: 900; line-height: 1; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; text-shadow: ${shadow}; white-space: nowrap; }
.roll { display: inline-block; height: 1em; overflow: hidden; vertical-align: top; }
.reel { display: block; }
.reel span { display: block; height: 1em; }
.glyph { display: inline-block; }
.meter { width: 60%; height: ${px(s * 0.018)}; border-radius: ${px(s * 0.009)}; background: ${soft}; overflow: hidden; }
.meter-fill { display: block; width: 100%; height: 100%; background: ${p.accent}; transform-origin: left center; }
.copy { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; justify-content: center; gap: ${px(s * 0.03)}; }
.vs { height: 100%; gap: ${px(s * 0.035)}; align-items: stretch; }
.vs.row { flex-direction: row; }
.vs.col { flex-direction: column; }
.panel { position: relative; flex: 1 1 0; min-width: 0; min-height: 0; overflow: hidden; display: flex; align-items: center; justify-content: center; text-align: center; padding: ${px(s * 0.05)}; border-radius: ${px(s * 0.03)}; }
.panel h2 { font-weight: 800; line-height: 1.08; overflow-wrap: anywhere; text-wrap: balance; }
.struck { position: relative; max-width: 100%; }
.before { background: ${mixHex(p.background, ink, 0.12)}; color: ${ink}; }
.after { background: ${p.accent}; color: ${p.accentInk}; box-shadow: 0 ${px(s * 0.03)} ${px(s * 0.08)} rgba(0, 0, 0, 0.25); }
.strike-wrap { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; transform: rotate(-6deg); }
.strike { display: block; width: 100%; height: ${px(s * 0.014)}; border-radius: ${px(s * 0.007)}; background: ${p.accent}; transform-origin: left center; }
.arrow { flex: 0 0 auto; align-self: center; display: flex; align-items: center; justify-content: center; width: ${px(s * 0.09)}; height: ${px(s * 0.09)}; border-radius: 50%; background: ${ink}; }
.chev { width: 34%; height: 34%; border-right: ${px(s * 0.012)} solid ${p.background}; border-bottom: ${px(s * 0.012)} solid ${p.background}; transform: rotate(${c.portrait ? 45 : -45}deg); }
.mark { max-width: ${px(s * 0.45)}; max-height: ${px(s * 0.16)}; object-fit: contain; }
.mono { display: flex; align-items: center; justify-content: center; width: ${px(s * 0.18)}; height: ${px(s * 0.18)}; border-radius: 50%; background: ${ink}; color: ${p.background}; font-size: ${px(s * 0.1)}; font-weight: 800; }
.ripple { position: absolute; z-index: -1; left: 50%; top: 50%; width: ${px(s * 0.5)}; height: ${px(s * 0.5)}; margin: ${px(-s * 0.25)} 0 0 ${px(-s * 0.25)}; border-radius: 50%; border: ${px(s * 0.01)} solid ${soft}; }
.cta { padding: 0.5em 1.3em; border-radius: 999px; background: ${p.accent}; color: ${p.accentInk}; font-weight: 800; max-width: 90%; overflow-wrap: anywhere; box-shadow: 0 ${px(s * 0.02)} ${px(s * 0.06)} rgba(0, 0, 0, 0.25); }
.corner-logo { position: absolute; top: 3.5%; right: 5%; max-width: ${px(s * 0.22)}; max-height: ${px(s * 0.07)}; object-fit: contain; }
.corner-logo.start { right: auto; left: ${pct(SHOWCASE_SIDE)}; top: ${pct(SHOWCASE_SIDE)}; }
.photo-bg { inset: -8%; }
.photo-bg img { display: block; width: 100%; height: 100%; object-fit: cover; filter: blur(${px(s * 0.04)}) brightness(0.7) saturate(1.2); }
.photo { inset: 3%; }
.photo img { display: block; width: 100%; height: 100%; object-fit: contain; }
${overlay ? '.scrim { background: linear-gradient(180deg, rgba(0, 0, 0, 0.62) 0%, rgba(0, 0, 0, 0.25) 45%, rgba(0, 0, 0, 0) 65%); }\n' : ''}.safe.showcase { top: ${pct(showcase?.top ?? SAFE_TOP)}; left: ${pct(SHOWCASE_SIDE)}; right: ${pct(SHOWCASE_SIDE)}; align-items: center; justify-content: center; }
.showcase.row { flex-direction: row; }
.showcase.col { flex-direction: column; }
.showcase .copy { flex: 1 1 0; }
.showcase.col .copy { flex: 0 0 auto; width: 100%; align-items: center; text-align: center; }
.showcase.col .bar { transform-origin: center; }
.device-wrap { position: relative; flex: 0 0 auto; }
.device-frame { position: absolute; }
.device { position: absolute; inset: 0; z-index: 1; display: flex; flex-direction: column; overflow: hidden; border-radius: ${px(s * 0.018)}; background: ${mixHex(p.background, ink, 0.16)}; border: ${px(showcase?.edge ?? 3)} solid ${mixHex(p.background, ink, 0.38)}; }
.device-bar { flex: 0 0 auto; display: flex; align-items: center; gap: ${px(s * 0.01)}; padding: 0 ${px(s * 0.018)}; }
.dot { width: ${px(s * 0.012)}; height: ${px(s * 0.012)}; border-radius: 50%; }
.dot:first-child { background: #ff5f57; }
.dot:nth-child(2) { background: #febc2e; }
.dot:nth-child(3) { background: #28c840; }
.viewport { position: relative; flex: 1 1 auto; overflow: hidden; }
.viewport img { position: absolute; top: 0; left: 0; display: block; max-width: none; object-fit: cover; object-position: top left; transform-origin: 0 0; }
.corner { position: absolute; top: 0; left: 0; width: ${px(s * 0.035)}; height: 52%; background: ${p.accent}; }
@keyframes rise { from { opacity: 0; transform: translateY(0.6em); } to { opacity: 1; transform: none; } }
@keyframes word-up { from { opacity: 0; transform: translateY(0.45em) scale(0.9); } to { opacity: 1; transform: none; } }
@keyframes pop { 0% { opacity: 0; transform: scale(0.5); } 65% { opacity: 1; transform: scale(1.06); } 100% { opacity: 1; transform: none; } }
@keyframes grow-x { from { transform: scaleX(0); } to { transform: none; } }
@keyframes spin-in { from { opacity: 0; transform: rotate(-90deg) scale(0.6); } to { opacity: 1; transform: none; } }
@keyframes slide-in { from { opacity: 0; transform: translateX(-40%); } to { opacity: 1; transform: none; } }
@keyframes wipe { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0 0 0 0); } }
@keyframes fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes ripple { from { opacity: 0.6; transform: scale(0.5); } to { opacity: 0; transform: scale(1.8); } }
@keyframes drift-a { from { transform: translate(0, 0) scale(1); } to { transform: translate(8%, 6%) scale(1.12); } }
@keyframes slow-push { from { transform: scale(1); } to { transform: scale(1.04); } }
${showcase ? showcaseKeyframes(showcase) : ''}@keyframes device-in { from { opacity: 0; transform: translateY(12%) scale(0.88); } to { opacity: 1; transform: none; } }
@keyframes scene-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(-3%) scale(0.97); } }
${rollKeyframes()}
</style>
</head>
<body>
<div id="root" data-composition-id="${SCENE_COMPOSITION_ID}" data-no-timeline data-start="0" data-width="${width}" data-height="${height}" data-duration="${seconds}" data-fps="${SCENE_FPS}" data-layout="${layout}">
<section id="scene-clip" class="clip" data-start="0" data-duration="${seconds}" data-track-index="0">
${LAYOUTS[layout](c)}${logo}
</section>
</div>
</body>
</html>
`;
}
