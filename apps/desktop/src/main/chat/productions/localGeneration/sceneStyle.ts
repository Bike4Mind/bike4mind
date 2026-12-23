export const SCENE_TEMPLATES = [
  'kinetic-headline',
  'stat-count',
  'split-shapes',
  'problem-solution',
  'end-card',
  'product-screen',
] as const;
export type SceneTemplate = (typeof SCENE_TEMPLATES)[number];

/** The display name for local motion-graphic key frames. */
export const SCENE_KEYFRAME_PREFIX = 'scene-keyframe-';

export interface SceneWords {
  headline: string;
  body?: string;
  kicker?: string;
}

const optionText = (options: Record<string, unknown> | undefined, key: string): string | undefined => {
  const value = options?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};

const optionIndex = (options: Record<string, unknown> | undefined, key: string): number | undefined => {
  const value = options?.[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
};

const PUNCH_MAX_WORDS = 9;
const PUNCH_CUT_WORDS = 6;
// A cut phrase must not end on one of these ("lives in").
const DANGLING = /^(a|an|the|and|or|but|of|in|on|to|for|with|by|at|from|your|our|its|is|are|that|one|all)$/i;

/**
 * A short on-screen phrase from a voice line ("Five AI tools. One studio." -> "Five AI tools."): its first sentence,
 * else its first clause, else its first few words. The caption carries the whole line.
 */
export function punchyPhrase(line: string): string {
  const words = (text: string) => text.split(/\s+/).filter(Boolean);
  const sentence = line.trim().match(/^.+?[.!?](?=\s|$)/)?.[0] ?? line.trim();
  if (words(sentence).length <= PUNCH_MAX_WORDS) return sentence;
  const clause = sentence.split(/\s*(?:[,;:]|\s-\s|\u2014)\s*/)[0]!;
  if (clause && words(clause).length <= PUNCH_MAX_WORDS) return clause;
  const cut = words(sentence).slice(0, PUNCH_CUT_WORDS);
  while (cut.length > 1 && DANGLING.test(cut.at(-1)!)) cut.pop();
  return cut.join(' ');
}

/**
 * A scene's on-screen copy. The title is a working name ("Hook", "CTA"), so it is never the headline while there is a
 * voice line or description. With Studio's captions on the line is already on screen, so the scene shows only a short
 * phrase from it.
 */
export function sceneWords(request: { prompt?: string; line?: string; options?: Record<string, unknown> }): SceneWords {
  const title = optionText(request.options, 'title');
  const description = optionText(request.options, 'description');
  const line = request.line?.trim() || undefined;
  const spoken = request.options?.captions === true ? undefined : line;
  const punch = line && !spoken ? punchyPhrase(line) : undefined;
  const headline = spoken ?? description ?? punch ?? title ?? request.prompt?.trim() ?? '';
  const body = spoken && description && description !== headline ? description : undefined;
  const kicker = optionText(request.options, 'intent');
  return { headline, ...(body && { body }), ...(kicker && { kicker }) };
}

/** The shot's words, intent and storyboard position, as productionLocal.ts passes them in `options`. */
export function sceneShot(request: { prompt?: string; line?: string; options?: Record<string, unknown> }): SceneShot {
  const index = optionIndex(request.options, 'shotIndex');
  const count = optionIndex(request.options, 'shotCount');
  const intent = optionText(request.options, 'intent');
  return {
    text: sceneWords(request),
    ...(intent && { intent }),
    ...(index !== undefined && { index }),
    ...(count !== undefined && { count }),
  };
}

export interface SceneShot {
  text: SceneWords;
  intent?: string;
  /** 0-based position of the shot in the storyboard, and how many shots it has. */
  index?: number;
  count?: number;
}

export interface SceneStat {
  match: string;
  index: number;
  value: number;
  prefix: string;
  suffix: string;
}

// A number standing alone: "24/7" and "B2B" are words, not stats.
const STAT =
  /(?<![\p{L}\p{N}_/.-]|\d,)([$\u20ac\u00a3]?)(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s?(%|x|k|m|\+))?(?![\p{L}\p{N}_/-]|[.,]\d)/giu;

/** The first number worth counting up to in `text`; a bare year is not one. */
export function sceneStat(text: string): SceneStat | undefined {
  for (const match of text.matchAll(STAT)) {
    const [whole, prefix = '', digits, suffix = ''] = match;
    const value = Number(digits.replace(/,/g, ''));
    if (!Number.isFinite(value) || value < 2) continue;
    if (!prefix && !suffix && /^(19|20)\d\d$/.test(digits)) continue;
    return { match: whole, index: match.index, value, prefix, suffix };
  }
  return undefined;
}

const hash = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
};

const END = /\b(cta|call to action|end ?card|outro|closing|sign[- ]?off|offer|shop now|buy|sign up|get started)\b/;

const BEFORE_AFTER = /^\s*before[:,-]?\s+(.+?)[\s.,;]+after[:,-]?\s+(.+?)\s*$/i;
const FROM_TO = /^\s*from\s+(.+?)\s+to\s+(.+?)[.!]?\s*$/i;
const ARROW = /^\s*(.+?)\s*->\s*(.+?)\s*$/;

/**
 * The before and after a contrast scene strikes through and resolves, only when one line spells both out
 * ("From spreadsheets to one dashboard"): a storyboard's title and voice line usually say the same thing.
 */
export function sceneContrast(words: SceneWords): { before: string; after: string } | undefined {
  for (const text of [words.headline, words.body]) {
    const match = text ? (BEFORE_AFTER.exec(text) ?? FROM_TO.exec(text) ?? ARROW.exec(text)) : null;
    if (match) return { before: match[1], after: match[2] };
  }
  return undefined;
}

/**
 * The text over a key frame made elsewhere. The title is a working name ("Hook"), so only the voice line is shown,
 * and only when Studio's captions are off and so not already showing it.
 */
export function overlayWords(request: { line?: string; options?: Record<string, unknown> }): SceneWords {
  const line = request.line?.trim();
  return { headline: request.options?.captions === false && line ? line : '' };
}

const STATS = /\b(stat|stats|number|numbers|proof|result|results|metric|data)\b/;
const HOOK = /\b(hook|intro|opening|open|title|headline|tease|teaser)\b/;
const SHOWCASE = /\b(product|reveal|feature|features|benefit|benefits|demo|how|showcase)\b/;

/** With product screens, every shot but the hook and the end card shows one. */
function pickWithScreens(shot: SceneShot, intent: string): SceneTemplate {
  if (END.test(intent)) return 'end-card';
  if (SHOWCASE.test(intent)) return 'product-screen';
  if (HOOK.test(intent)) return 'kinetic-headline';
  const index = shot.index ?? 0;
  if (shot.count && shot.count > 1 && index === shot.count - 1) return 'end-card';
  return index === 0 ? 'kinetic-headline' : 'product-screen';
}

/**
 * Same shot, same template: from the intent first, then the words, then the shot's place in the cut. `screens` says
 * the production has product screenshots to show.
 */
export function pickSceneTemplate(shot: SceneShot, options: { screens?: boolean } = {}): SceneTemplate {
  const intent = (shot.intent ?? '').toLowerCase();
  if (options.screens) return pickWithScreens(shot, intent);
  if (END.test(intent)) return 'end-card';
  if (sceneContrast(shot.text)) return 'problem-solution';
  if (sceneStat(shot.text.headline) || (STATS.test(intent) && sceneStat(shot.text.body ?? ''))) return 'stat-count';
  if (HOOK.test(intent)) return 'kinetic-headline';
  if (SHOWCASE.test(intent)) return 'split-shapes';
  const index = shot.index ?? 0;
  if (shot.count && shot.count > 1 && index === shot.count - 1) return 'end-card';
  if (index === 0) return 'kinetic-headline';
  return (hash(shot.text.headline) + index) % 2 === 0 ? 'split-shapes' : 'kinetic-headline';
}

/** The screenshot a shot shows, spread across shots by storyboard position. */
export function screenIndex(shot: Pick<SceneShot, 'index'>, screenCount: number): number {
  return screenCount > 0 ? (shot.index ?? 0) % screenCount : 0;
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_COLORS = ['#5b2bff', '#ff3d81', '#ffb703'];

const rgb = (hex: string): number[] => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const toHex = (channels: number[]) =>
  `#${channels
    .map(c =>
      Math.round(Math.min(255, Math.max(0, c)))
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;

export const mixHex = (from: string, to: string, t: number): string => {
  const a = rgb(from);
  const b = rgb(to);
  return toHex(a.map((c, i) => c + (b[i] - c) * t));
};

export const luminance = (hex: string): number => {
  const [r, g, b] = rgb(hex).map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (x: string, y: string) => {
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
};

/** Rotates the hue of `hex` by `degrees`, for a second gradient stop when the brand has one colour. */
export function rotateHue(hex: string, degrees: number): string {
  const [r, g, b] = rgb(hex).map(v => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return hex;
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (((h * 60 + degrees) % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r1, g1, b1] =
    h < 60
      ? [c, x, 0]
      : h < 120
        ? [x, c, 0]
        : h < 180
          ? [0, c, x]
          : h < 240
            ? [0, x, c]
            : h < 300
              ? [x, 0, c]
              : [c, 0, x];
  return toHex([r1, g1, b1].map(v => (v + m) * 255));
}

/** Near-black brand colours are lifted toward white until a gradient built on them reads as colour. */
const lift = (hex: string, minLuminance: number): string => {
  let out = hex;
  for (let t = 0.1; luminance(out) < minLuminance && t <= 1; t += 0.1) out = mixHex(hex, '#ffffff', t);
  return out;
};

export interface ScenePalette {
  /** Gradient stops, brightest last. */
  from: string;
  via: string;
  to: string;
  ink: string;
  /** The accent for bars, pills and highlights, readable against `ink`'s opposite. */
  accent: string;
  accentInk: string;
}

export function scenePalette(colors: readonly string[]): ScenePalette {
  const valid = colors.filter(color => HEX.test(color)).map(color => color.toLowerCase());
  const brand = valid.length > 0 ? valid : DEFAULT_COLORS;
  const from = lift(brand[0], 0.08);
  const via = lift(brand[1] ?? rotateHue(brand[0], 40), 0.1);
  const to = lift(brand[2] ?? mixHex(via, rotateHue(via, 35), 0.6), 0.16);
  const middle = mixHex(from, via, 0.5);
  const ink = contrast('#ffffff', middle) >= contrast('#111111', middle) ? '#ffffff' : '#111111';
  const accent =
    [brand[2], brand[1], to].find((color): color is string => !!color && contrast(color, middle) >= 1.6) ?? ink;
  const accentInk = contrast('#ffffff', accent) >= contrast('#111111', accent) ? '#ffffff' : '#111111';
  return { from, via, to, ink, accent, accentInk };
}

/** A family name safe inside a quoted CSS string; anything else falls back to the system stack. */
export const cssFontStack = (family: string | undefined): string => {
  const fallback = 'system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';
  const safe = family?.trim().replace(/[^\w\s-]/g, '');
  return safe ? `"${safe}", ${fallback}` : fallback;
};

export const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
