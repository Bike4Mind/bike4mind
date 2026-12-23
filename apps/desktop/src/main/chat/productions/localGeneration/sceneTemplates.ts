import {
  cssFontStack,
  escapeHtml,
  sceneContrast,
  scenePalette,
  sceneStat,
  type ScenePalette,
  type SceneTemplate,
  type SceneWords,
} from './sceneStyle';

export const SCENE_COMPOSITION_ID = 'scene';
export const SCENE_FPS = 30;
/** Every entrance has finished and no exit has started by this point of a scene. */
export const SCENE_SNAPSHOT_FRACTION = 0.6;
/** The bottom of the frame kept free of scene text, for Studio's captions. */
export const CAPTION_SAFE_FRACTION = 0.22;
const SAFE_TOP = 0.07;
const SAFE_SIDE = 0.07;

export type SceneLayout = SceneTemplate | 'image-overlay';

export interface SceneInput {
  template: SceneTemplate;
  words: SceneWords;
  colors: readonly string[];
  fontFamily?: string;
  /** File names relative to the composition directory. */
  logoFile?: string;
  /** A key frame made elsewhere (an upload, a credits image): animated under a text layer instead of a scene. */
  imageFile?: string;
  /** A product screenshot the product-screen template frames in an app window. */
  screenFile?: string;
  size: { width: number; height: number };
  durationSeconds: number;
}

const statInWords = (words: SceneWords) => sceneStat(words.headline) ?? sceneStat(words.body ?? '');

/** The layout actually drawn: a template whose words do not fit it falls back to the kinetic headline. */
export function sceneLayout(input: Pick<SceneInput, 'template' | 'words' | 'imageFile' | 'screenFile'>): SceneLayout {
  if (input.imageFile) return 'image-overlay';
  if (input.template === 'product-screen' && !input.screenFile) return 'split-shapes';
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
}

function makeCtx(input: SceneInput, p: ScenePalette): Ctx {
  const { width: w, height: h } = input.size;
  const d = input.durationSeconds;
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
    safeW: w * (1 - 2 * SAFE_SIDE),
    safeH: h * (1 - SAFE_TOP - CAPTION_SAFE_FRACTION),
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

function splitShapes(c: Ctx): string {
  const artW = c.portrait ? c.safeW : c.safeW * 0.42;
  const artH = c.portrait ? c.safeH * 0.42 : c.safeH;
  const s = Math.min(artW, artH);
  const box = (size: number, left: number, top: number) =>
    `width: ${px(size)}; height: ${px(size)}; left: ${px(left)}; top: ${px(top)};`;
  const disc = s * 0.78;
  const ring = s * 0.96;
  const tile = s * 0.34;
  const { headline, body } = c.words;
  const copyW = c.portrait ? c.safeW : c.safeW * 0.53;
  const copyH = c.portrait ? c.safeH * 0.53 : c.safeH;
  const type = copySizes(c, headline, body, copyW, copyH - c.short * 0.09, c.portrait ? 0.95 : 0.85);
  return `<div class="safe split ${c.portrait ? 'col' : 'row'}">
<div class="art" style="height: ${px(artH)}; ${exit(c, 0.1)}">
<div class="shape disc" style="${box(disc, (artW - disc) / 2, (artH - disc) / 2)} ${enter(c, 'pop', c.t(0))}"></div>
<div class="shape ring2" style="${box(ring, (artW - ring) / 2, (artH - ring) / 2)} ${enter(c, 'spin-in', c.t(0.15))}"></div>
<div class="shape tile" style="${box(tile, artW / 2 + s * 0.1, artH / 2 + s * 0.06)} ${enter(c, 'slide-in', c.t(0.3))}"></div>
<div class="shape stripes" style="width: ${px(s * 0.5)}; height: ${px(s * 0.16)}; left: ${px(artW / 2 - s * 0.52)}; top: ${px(artH / 2 - s * 0.42)}; ${enter(c, 'wipe', c.t(0.45))}"></div>
</div>
<div class="copy" style="${exit(c)}">
${bar(c, 0.2)}
<h1 class="headline" style="font-size: ${px(type.heading)}">${kinetic(c, headline, 0.3, 0.75)}</h1>${bodyHtml(c, body, 1, type.body)}
</div>
</div>`;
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

/** The screenshot in an app window beside the copy (wide frames) or under it (square and tall ones). */
function productScreen(c: Ctx): string {
  const stacked = c.h >= c.w * 0.9;
  const gap = c.short * 0.05;
  const barH = c.short * 0.04;
  const copyW = stacked ? c.safeW : c.safeW * 0.36;
  const copyH = stacked ? c.safeH * 0.32 : c.safeH;
  const deviceW = stacked ? c.safeW : c.safeW - copyW - gap;
  const deviceH = stacked ? c.safeH - copyH - gap : Math.min(c.safeH, (deviceW - c.short * 0.016) / 1.6 + barH);
  const { headline, body } = c.words;
  const type = copySizes(c, headline, body, copyW, copyH - c.short * 0.06, stacked ? 0.8 : 0.7);
  const screen = escapeHtml(c.screenFile ?? '');
  const dots = [0, 1, 2].map(() => '<span class="dot"></span>').join('');
  return `<div class="safe showcase ${stacked ? 'col' : 'row'}" style="gap: ${px(gap)};">
<div class="copy" style="${stacked ? `height: ${px(copyH)}; ` : ''}${exit(c)}">
${bar(c, 0.35)}
<h1 class="headline" style="font-size: ${px(type.heading)}">${kinetic(c, headline, 0.4, 0.8)}</h1>${bodyHtml(c, body, 1, type.body)}
</div>
<div class="device-wrap" style="width: ${px(deviceW)}; height: ${px(deviceH)}; ${exit(c, 0.1)}">
<div class="glow" style="${enter(c, 'glow-in', c.t(0), Math.min(1.4, c.d * 0.3))}"></div>
<div class="device" style="${enter(c, 'device-in', c.t(0), c.enterDur * 1.3)}">
<div class="device-bar" style="height: ${px(barH)};">${dots}</div>
<div class="viewport"><img src="${screen}" alt="" style="animation: ${anim('ui-pan', c.d, 0, 'both', 'linear')};" /></div>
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
  'split-shapes': splitShapes,
  'problem-solution': problemSolution,
  'end-card': endCard,
  'product-screen': productScreen,
  'image-overlay': imageOverlay,
};

function background(c: Ctx): string {
  if (c.imageFile) return '';
  const blob = (cls: string, size: number, left: string, top: string, color: string, drift: string) =>
    `<div class="blob ${cls}" style="width: ${px(size)}; height: ${px(size)}; left: ${left}; top: ${top}; background: radial-gradient(circle, ${color} 0%, ${color}00 68%); animation: ${anim(drift, c.d, 0, 'both', 'linear')};"></div>`;
  return `<div class="bg">
${blob('b1', c.short * 1.1, '-18%', '-25%', c.p.to, 'drift-a')}
${blob('b2', c.short * 0.9, '55%', '35%', c.p.accent, 'drift-b')}
${blob('b3', c.short * 0.7, '20%', '60%', c.p.via, 'drift-a')}
<div class="sheen" style="animation: ${anim('sheen', Math.min(1.2, c.d * 0.3), c.t(0.5), 'both', EASE_IN)};"></div>
</div>`;
}

function rollKeyframes(): string {
  return [...Array(10).keys()]
    .map(n => `@keyframes roll-${n} { from { transform: translateY(0); } to { transform: translateY(-${10 + n}em); } }`)
    .join('\n');
}

/**
 * One shot as a standalone, seek-safe HyperFrames composition: finite CSS keyframes only (no script, nothing
 * fetched), entrances staggered over the first ~60% and one exit at the end. Scene text stays above the bottom
 * CAPTION_SAFE_FRACTION of the frame. data-no-timeline: no GSAP timeline is registered, so the renderer must not wait for one.
 */
export function buildSceneHtml(input: SceneInput): string {
  const layout = sceneLayout(input);
  const { width, height } = input.size;
  const seconds = Number(input.durationSeconds.toFixed(3));
  const p = scenePalette(input.colors);
  const c = makeCtx({ ...input, durationSeconds: seconds }, p);
  const ink = layout === 'image-overlay' ? '#ffffff' : p.ink;
  const shadow = ink === '#ffffff' ? '0 0.04em 0.22em rgba(0, 0, 0, 0.28)' : 'none';
  const soft = ink === '#ffffff' ? 'rgba(255, 255, 255, 0.28)' : 'rgba(17, 17, 17, 0.2)';
  const logo =
    input.logoFile && layout !== 'end-card'
      ? `\n<img class="corner-logo" src="${escapeHtml(input.logoFile)}" alt="" style="${enter(c, 'fade', c.t(0))}" />`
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
html, body { width: ${width}px; height: ${height}px; overflow: hidden; background: ${p.from}; }
#root { position: relative; width: 100%; height: 100%; overflow: hidden; color: ${ink}; font-family: ${cssFontStack(input.fontFamily)}; background: linear-gradient(135deg, ${p.from} 0%, ${p.via} 55%, ${p.to} 100%); }
.clip { position: absolute; inset: 0; overflow: hidden; }
.bg, .photo-bg, .photo, .scrim { position: absolute; inset: 0; }
.blob { position: absolute; border-radius: 50%; }
.sheen { position: absolute; top: -30%; left: 0; width: 28%; height: 160%; background: linear-gradient(90deg, rgba(255, 255, 255, 0), rgba(255, 255, 255, 0.2), rgba(255, 255, 255, 0)); }
.safe { position: absolute; top: ${pct(SAFE_TOP)}; left: ${pct(SAFE_SIDE)}; right: ${pct(SAFE_SIDE)}; bottom: ${pct(CAPTION_SAFE_FRACTION)}; display: flex; }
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
.split { gap: 5%; }
.split.row { flex-direction: row; align-items: center; }
.split.col { flex-direction: column; }
.art { position: relative; flex: 0 0 42%; }
.split.col .art { width: 100%; }
.copy { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; justify-content: center; gap: ${px(s * 0.03)}; }
.shape { position: absolute; }
.disc { border-radius: 50%; background: radial-gradient(circle at 30% 30%, ${p.accent}, ${p.via}); box-shadow: 0 ${px(s * 0.03)} ${px(s * 0.08)} rgba(0, 0, 0, 0.25); }
.ring2 { border-radius: 50%; border: ${px(s * 0.012)} dashed ${soft}; }
.tile { border-radius: 18%; background: ${p.from}; border: ${px(s * 0.01)} solid ${ink}; }
.stripes { border-radius: ${px(s * 0.01)}; background: repeating-linear-gradient(90deg, ${ink} 0, ${ink} ${px(s * 0.02)}, rgba(0, 0, 0, 0) ${px(s * 0.02)}, rgba(0, 0, 0, 0) ${px(s * 0.045)}); }
.vs { height: 100%; gap: ${px(s * 0.035)}; align-items: stretch; }
.vs.row { flex-direction: row; }
.vs.col { flex-direction: column; }
.panel { position: relative; flex: 1 1 0; min-width: 0; min-height: 0; overflow: hidden; display: flex; align-items: center; justify-content: center; text-align: center; padding: ${px(s * 0.05)}; border-radius: ${px(s * 0.03)}; }
.panel h2 { font-weight: 800; line-height: 1.08; overflow-wrap: anywhere; text-wrap: balance; }
.struck { position: relative; max-width: 100%; }
.before { background: rgba(0, 0, 0, 0.26); color: rgba(255, 255, 255, 0.86); }
.after { background: ${p.accent}; color: ${p.accentInk}; box-shadow: 0 ${px(s * 0.03)} ${px(s * 0.08)} rgba(0, 0, 0, 0.25); }
.strike-wrap { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; transform: rotate(-6deg); }
.strike { display: block; width: 100%; height: ${px(s * 0.014)}; border-radius: ${px(s * 0.007)}; background: ${p.accent}; transform-origin: left center; }
.arrow { flex: 0 0 auto; align-self: center; display: flex; align-items: center; justify-content: center; width: ${px(s * 0.09)}; height: ${px(s * 0.09)}; border-radius: 50%; background: ${ink}; }
.chev { width: 34%; height: 34%; border-right: ${px(s * 0.012)} solid ${p.from}; border-bottom: ${px(s * 0.012)} solid ${p.from}; transform: rotate(${c.portrait ? 45 : -45}deg); }
.mark { max-width: ${px(s * 0.45)}; max-height: ${px(s * 0.16)}; object-fit: contain; }
.mono { display: flex; align-items: center; justify-content: center; width: ${px(s * 0.18)}; height: ${px(s * 0.18)}; border-radius: 50%; background: ${ink}; color: ${p.from}; font-size: ${px(s * 0.1)}; font-weight: 800; }
.ripple { position: absolute; z-index: -1; left: 50%; top: 50%; width: ${px(s * 0.5)}; height: ${px(s * 0.5)}; margin: ${px(-s * 0.25)} 0 0 ${px(-s * 0.25)}; border-radius: 50%; border: ${px(s * 0.01)} solid ${soft}; }
.cta { padding: 0.5em 1.3em; border-radius: 999px; background: ${p.accent}; color: ${p.accentInk}; font-weight: 800; max-width: 90%; overflow-wrap: anywhere; box-shadow: 0 ${px(s * 0.02)} ${px(s * 0.06)} rgba(0, 0, 0, 0.25); }
.corner-logo { position: absolute; top: 3.5%; right: 5%; max-width: ${px(s * 0.22)}; max-height: ${px(s * 0.07)}; object-fit: contain; }
.photo-bg { inset: -8%; }
.photo-bg img { display: block; width: 100%; height: 100%; object-fit: cover; filter: blur(${px(s * 0.04)}) brightness(0.7) saturate(1.2); }
.photo { inset: 3%; }
.photo img { display: block; width: 100%; height: 100%; object-fit: contain; }
.scrim { background: linear-gradient(180deg, rgba(0, 0, 0, 0.62) 0%, rgba(0, 0, 0, 0.25) 45%, rgba(0, 0, 0, 0) 65%); }
.showcase { align-items: center; }
.showcase.row { flex-direction: row; }
.showcase.col { flex-direction: column; }
.showcase .copy { flex: 1 1 0; }
.showcase.col .copy { flex: 0 0 auto; width: 100%; align-items: center; text-align: center; }
.showcase.col .bar { transform-origin: center; }
.device-wrap { position: relative; flex: 0 0 auto; }
.glow { position: absolute; inset: -12%; z-index: 0; border-radius: 50%; background: radial-gradient(closest-side, ${p.accent}, ${p.via}88 45%, ${p.via}00 100%); filter: blur(${px(s * 0.04)}); }
.device { position: absolute; inset: 0; z-index: 1; display: flex; flex-direction: column; overflow: hidden; border-radius: ${px(s * 0.022)}; background: #0d0f14; border: ${px(s * 0.008)} solid #1b1e26; box-shadow: 0 ${px(s * 0.03)} ${px(s * 0.09)} rgba(0, 0, 0, 0.45); }
.device-bar { flex: 0 0 auto; display: flex; align-items: center; gap: ${px(s * 0.01)}; padding: 0 ${px(s * 0.018)}; background: #1b1e26; }
.dot { width: ${px(s * 0.012)}; height: ${px(s * 0.012)}; border-radius: 50%; background: rgba(255, 255, 255, 0.35); }
.dot:first-child { background: #ff5f57; }
.dot:nth-child(2) { background: #febc2e; }
.dot:nth-child(3) { background: #28c840; }
.viewport { position: relative; flex: 1 1 auto; overflow: hidden; background: #ffffff; }
.viewport img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top left; transform-origin: 30% 20%; }
.corner { position: absolute; top: 0; left: 0; width: ${px(s * 0.035)}; height: 52%; background: linear-gradient(180deg, ${p.accent}, ${p.via}); }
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
@keyframes drift-b { from { transform: translate(0, 0) scale(1); } to { transform: translate(-10%, -4%) scale(1.08); } }
@keyframes sheen { from { transform: translateX(-120%) skewX(-18deg); } to { transform: translateX(420%) skewX(-18deg); } }
@keyframes slow-push { from { transform: scale(1); } to { transform: scale(1.04); } }
@keyframes ui-pan { from { transform: scale(1.04) translate(0, 0); } to { transform: scale(1.16) translate(-4%, -5%); } }
@keyframes device-in { from { opacity: 0; transform: translateY(12%) scale(0.88); } to { opacity: 1; transform: none; } }
@keyframes glow-in { from { opacity: 0; transform: scale(0.6); } to { opacity: 0.85; transform: none; } }
@keyframes scene-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(-3%) scale(0.97); } }
${rollKeyframes()}
</style>
</head>
<body>
<div id="root" data-composition-id="${SCENE_COMPOSITION_ID}" data-no-timeline data-start="0" data-width="${width}" data-height="${height}" data-duration="${seconds}" data-fps="${SCENE_FPS}" data-layout="${layout}">
<section id="scene-clip" class="clip" data-start="0" data-duration="${seconds}" data-track-index="0">
${background(c)}${LAYOUTS[layout](c)}${logo}
</section>
</div>
</body>
</html>
`;
}
