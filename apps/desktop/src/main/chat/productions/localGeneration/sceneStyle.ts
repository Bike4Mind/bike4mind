export const SCENE_TEMPLATES = [
  'kinetic-headline',
  'stat-count',
  'statement',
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
  if (SHOWCASE.test(intent)) return 'statement';
  const index = shot.index ?? 0;
  if (shot.count && shot.count > 1 && index === shot.count - 1) return 'end-card';
  if (index === 0) return 'kinetic-headline';
  return (hash(shot.text.headline) + index) % 2 === 0 ? 'statement' : 'kinetic-headline';
}

/**
 * The project page is captured (projectCapture.ts) in a viewport this much of the output size: the layout matches the
 * aspect while each still stays small to upload.
 */
export const PAGE_VIEWPORT_SCALE = 2 / 3;

/** The screenshot a shot shows, spread across shots by storyboard position. */
export function screenIndex(shot: Pick<SceneShot, 'index'>, screenCount: number): number {
  return screenCount > 0 ? (shot.index ?? 0) % screenCount : 0;
}

const HEX = /^#[0-9a-fA-F]{6}$/;
/** Only for a scene with no brand colours and no image to take one from. */
const PLAIN_SURFACE = '#f5f5f5';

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

const chroma = (hex: string): number => {
  const channels = rgb(hex);
  return Math.max(...channels) - Math.min(...channels);
};

const readableOn = (hex: string): string =>
  contrast('#ffffff', hex) >= contrast('#111111', hex) ? '#ffffff' : '#111111';

/** A near-grey that is very dark or very light, as a product's page background is. */
const isPageColor = (hex: string): boolean => {
  const light = luminance(hex);
  return chroma(hex) <= 40 && (light <= 0.06 || light >= 0.8);
};

export interface ScenePalette {
  /** One flat colour behind the whole scene. */
  background: string;
  ink: string;
  /** The accent for bars, pills and highlights; `ink` when no brand colour stands out from the background. */
  accent: string;
  accentInk: string;
}

export const sceneColors = (colors: readonly string[]): string[] =>
  colors.filter(color => HEX.test(color)).map(color => color.toLowerCase());

/** Background, text and accent, each one of the brand's own colours where it has a fit. `imageColor` is the shot image's. */
export function scenePalette(colors: readonly string[], imageColor?: string): ScenePalette {
  const brand = sceneColors(colors);
  const background =
    brand.find(isPageColor) ?? brand[0] ?? sceneColors(imageColor ? [imageColor] : [])[0] ?? PLAIN_SURFACE;
  const ink = brand.find(color => chroma(color) <= 60 && contrast(color, background) >= 7) ?? readableOn(background);
  const visible = brand.filter(color => color !== ink && contrast(color, background) >= 2);
  const accent = visible.find(color => chroma(color) > 60) ?? visible[0] ?? ink;
  return { background, ink, accent, accentInk: readableOn(accent) };
}

/** The palette for text over a darkened photo, where a dark accent would vanish. */
export function overlayPalette(palette: ScenePalette): ScenePalette {
  const accent = contrast(palette.accent, '#333333') >= 2 ? palette.accent : '#ffffff';
  return { ...palette, ink: '#ffffff', accent, accentInk: readableOn(accent) };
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
