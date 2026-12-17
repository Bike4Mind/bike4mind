import type { Element as StylisElement } from 'stylis';

const PX_PER_REM = 16;

/** Lines and effects stay crisp at any text size; corner radii scale with their box. */
const FIXED_PROPERTY =
  /^(-webkit-)?(border(?!.*radius|-spacing)|outline|box-shadow|text-shadow|filter|backdrop-filter|stroke|text-decoration|column-rule)|^--.*(shadow|focus-thickness)/i;

// Quoted strings and url() match first and are kept as they are. Lowercase only: CSS units are
// case-insensitive, so realPx's `PX` opts a length out.
const PX_LENGTH = /url\([^)]*\)|"[^"]*"|'[^']*'|(?<![\w#.-])(-?(?:\d+\.?\d*|\.\d+))px\b/g;

const SINGLE_PX_LENGTH = /^(\d+\.?\d*)px$/;
/** Narrower than this, even 150% fits the smallest phones. */
const CAPPED_WIDTH_MIN_PX = 210;

/**
 * Rewrites px lengths above 1px to rem, so they follow the root font size (see applyTextSize). A wide
 * `width`/`min-width` stops growing at the viewport edge, so a dialog that fits a phone at 100% still
 * fits at 150%; one already wider than the viewport (a scrolling table) keeps its px width.
 */
export function pxToRem(property: string, value: string): string {
  if (!value.includes('px') || FIXED_PROPERTY.test(property)) return value;
  const wide = property === 'width' || property === 'min-width' ? Number(SINGLE_PX_LENGTH.exec(value)?.[1]) : NaN;
  if (wide >= CAPPED_WIDTH_MIN_PX) return `min(${wide / PX_PER_REM}rem, max(${wide}px, 100vw))`;
  return value.replace(PX_LENGTH, (match, length: string | undefined) =>
    length === undefined || Math.abs(Number(length)) <= 1 ? match : `${Number(length) / PX_PER_REM}rem`
  );
}

/**
 * Emotion (stylis) plugin applying pxToRem to every `sx`, `styled` and GlobalStyles declaration.
 * Media and container query conditions are not declarations, so breakpoints stay in px. Runs before
 * the prefixer, which copies the value.
 */
export function pxToRemPlugin(element: StylisElement): void {
  if (element.type !== 'decl' || typeof element.props !== 'string' || typeof element.children !== 'string') return;
  const converted = pxToRem(element.props, element.children);
  if (converted === element.children) return;
  element.children = converted;
  element.value = `${element.props}:${converted};`;
}

/**
 * A measured or pointer length (getBoundingClientRect, clientX, innerHeight) for `sx`/`styled`. It is
 * already in on-screen pixels, so converting it to rem would scale it a second time.
 */
export const realPx = (length: number): string => `${length}PX`;

/** The current on-screen pixels of a size written as `designPx` in `sx`, to compare with measurements. */
export function scaledPx(designPx: number): number {
  const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return designPx * ((rootFontSize || PX_PER_REM) / PX_PER_REM);
}
