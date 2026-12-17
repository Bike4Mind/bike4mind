/**
 * Steps for the "Text size" preference, as percentages. The web client applies the value as the
 * root font size, which scales the whole UI (applyTextSize in apps/client).
 */
export const TEXT_SIZES = [90, 100, 110, 125, 150] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

export const DEFAULT_TEXT_SIZE: TextSize = 100;

export function isTextSize(value: unknown): value is TextSize {
  return typeof value === 'number' && (TEXT_SIZES as readonly number[]).includes(value);
}

/** The neighbouring step, or `null` when `current` is already the smallest/largest. */
export function stepTextSize(current: TextSize, direction: 'smaller' | 'larger'): TextSize | null {
  const index = TEXT_SIZES.indexOf(current);
  const next = TEXT_SIZES[direction === 'larger' ? index + 1 : index - 1];
  return next ?? null;
}
