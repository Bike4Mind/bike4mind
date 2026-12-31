/** What the director fills into a template's ready-made shot (fill.ts reads it), and what a layout is. */

export const FILL_LIMITS = {
  shots: 12,
  headline: { words: 8, chars: 44 },
  line: { words: 12, chars: 72 },
  label: { words: 4, chars: 26 },
  cta: { words: 5, chars: 30 },
  url: { words: 1, chars: 40 },
  blockText: { words: 12, chars: 64 },
  blockDetail: { words: 4, chars: 24 },
  blocks: 7,
  html: 4000,
  css: 3000,
} as const;

export const BLOCK_TYPES = ['bar', 'row', 'me', 'reply', 'field', 'button', 'stat'] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

export interface UiBlock {
  type: BlockType;
  text: string;
  detail?: string;
  /** What the detail, or the text when there is none, turns into once the tap lands. */
  after?: string;
  /** Appears once the tap lands. */
  late?: boolean;
  tap?: boolean;
}

export interface ImageVisual {
  kind: 'image';
  path: string;
  label?: string;
  /** Art with a transparent background: shown whole, without a window. */
  cutout?: boolean;
  pixelArt?: boolean;
  /** Percent of the picture, from its top left. */
  focus?: { x: number; y: number };
  tap?: boolean;
}

export interface UiVisual {
  kind: 'ui';
  screen: string;
  label?: string;
  blocks: UiBlock[];
}

export interface HtmlVisual {
  kind: 'html';
  screen: string;
  label?: string;
  html: string;
  css: string;
}

export type ShotVisual = ImageVisual | UiVisual | HtmlVisual;

export interface UiTheme {
  background: string;
  text: string;
  accent: string;
}

export interface ShotFill {
  layout: string;
  headline: string;
  line?: string;
  cta?: string;
  url?: string;
  /** Path of the logo file. */
  logo?: string;
  visuals: ShotVisual[];
}

export type ShotRole = 'opening' | 'middle' | 'closing';

/** The markup of a filled shot's parts, ready for a layout to place. */
export interface ShotParts {
  fill: ShotFill;
  /** Headline and line, fitted to the cell they are put in. */
  say: string;
  /**
   * The visual at this position with its label, or nothing when it was not given. `extra` is class names: `fill` crops
   * a picture further to fill its cell, `named` puts the label above it instead of on it.
   */
  cell(index: number, extra?: string): string;
  logo: string;
  cta: string;
  url: string;
  /** The film's first shot has nothing to arrive from. */
  first: boolean;
}

export interface ShotLayout {
  id: string;
  role: ShotRole;
  /** One line for the director: what it shows and how it moves. */
  about: string;
  visuals: readonly [min: number, max: number];
  /** For compositions that crop into or overlap a picture, which an interface cannot survive. */
  imagesOnly?: boolean;
  html(parts: ShotParts): string;
  css?: string;
  /** May use tl, look, shotFrame and the calls of stage.ts. */
  script(parts: ShotParts): string;
}

/** How one template dresses the shared parts. */
export interface ShotDress {
  /** The headline's markup, one element that fitWords can size. */
  words(headline: string): string;
  tag(label: string): string;
  /** The supporting line under the headline; plain text when left out. */
  line?(text: string): string;
  cta(text: string): string;
  url(text: string): string;
  /** What the logo stands on. */
  ground: 'dark' | 'light';
  /** Wraps a visual's content; `id` must be on the element whose size is fitted. */
  frame(
    content: string,
    options: { id: string; cutout: boolean; image: boolean; attributes: string; index: number; background: string }
  ): string;
  css: string;
  layouts: readonly ShotLayout[];
}
