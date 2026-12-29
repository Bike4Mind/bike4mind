/** A small decoded copy of a screenshot. */
export interface ScreenPixels {
  width: number;
  height: number;
  bgra: Uint8Array;
}

export type ScreenPixelsReader = (path: string) => Promise<ScreenPixels | undefined>;

const SAMPLE_WIDTH_PX = 320;
// Luminance steps (0-255): below the first is a soft gradient, and past the second a hard edge counts no more than text.
const EDGE_MIN = 10;
const EDGE_MAX = 64;
const STEP = 2;
/** Views holding nearly as much detail as the fullest one compete on centring it and on not slicing through it. */
const NEARLY_BEST = 0.9;
/** How much detail under a view's edges counts against it, beside being off centre. */
const CUT_WEIGHT = 4;

export const readScreenPixels: ScreenPixelsReader = async path => {
  // Loaded on use: the generators are also imported outside Electron.
  const { nativeImage } = await import('electron');
  const image = nativeImage.createFromPath(path);
  if (image.isEmpty()) return undefined;
  const small = image.resize({ width: SAMPLE_WIDTH_PX });
  return { ...small.getSize(), bgra: small.toBitmap() };
};

const clamp = (value: number, max: number) => Math.min(Math.max(0, max), Math.max(0, value));

/**
 * The top left corner, as fractions of the screenshot, of the `view` (also fractions) that shows the most text and
 * controls, centred on them and with little cut by its edges; a view a little above the middle when there are no
 * pixels to judge by.
 */
export function focusArea(
  pixels: ScreenPixels | undefined,
  view: { width: number; height: number }
): { x: number; y: number } {
  const middle = { x: clamp((1 - view.width) / 2, 1), y: clamp(0.42 - view.height / 2, 1 - view.height) };
  if (!pixels || pixels.width < 2 || pixels.height < 2) return middle;
  const { width, height, bgra } = pixels;
  if (bgra.length !== width * height * 4) return middle;

  const light = new Float64Array(width * height);
  for (let i = 0; i < light.length; i++) {
    light[i] = 0.114 * bgra[i * 4]! + 0.587 * bgra[i * 4 + 1]! + 0.299 * bgra[i * 4 + 2]!;
  }
  // Summed-area tables of the detail and of its x and y moments.
  const row = width + 1;
  const tables = [0, 1, 2].map(() => new Float64Array(row * (height + 1)));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * width + x;
      const edge = Math.max(
        x > 0 ? Math.abs(light[at]! - light[at - 1]!) : 0,
        y > 0 ? Math.abs(light[at]! - light[at - width]!) : 0
      );
      const detail = edge < EDGE_MIN ? 0 : Math.min(edge, EDGE_MAX);
      for (const [moment, table] of tables.entries()) {
        const value = detail * (moment === 0 ? 1 : moment === 1 ? x : y);
        const cell = (y + 1) * row + x + 1;
        table[cell] = value + table[cell - 1]! + table[cell - row]! - table[cell - row - 1]!;
      }
    }
  }
  const w = Math.min(width, Math.max(1, Math.round(view.width * width)));
  const h = Math.min(height, Math.max(1, Math.round(view.height * height)));
  const sum = (table: Float64Array, x: number, y: number, sw = w, sh = h) =>
    table[(y + sh) * row + x + sw]! - table[y * row + x + sw]! - table[(y + sh) * row + x]! + table[y * row + x]!;
  /** The detail lying under the view's edges, leaving out edges that are the screenshot's own. */
  const cut = (x: number, y: number) =>
    (x > 0 ? sum(tables[0]!, x - 1, y, 2, h) : 0) +
    (x + w < width ? sum(tables[0]!, x + w - 1, y, 2, h) : 0) +
    (y > 0 ? sum(tables[0]!, x, y - 1, w, 2) : 0) +
    (y + h < height ? sum(tables[0]!, x, y + h - 1, w, 2) : 0);

  const views: { x: number; y: number; detail: number }[] = [];
  for (let y = 0; y <= height - h; y += STEP) {
    for (let x = 0; x <= width - w; x += STEP) views.push({ x, y, detail: sum(tables[0]!, x, y) });
  }
  const most = views.reduce((best, { detail }) => Math.max(best, detail), 0);
  if (most <= 0) return middle;
  let chosen = middle;
  let lowest = Infinity;
  for (const { x, y, detail } of views) {
    if (detail < most * NEARLY_BEST) continue;
    const off = Math.hypot(sum(tables[1]!, x, y) / detail - (x + w / 2), sum(tables[2]!, x, y) / detail - (y + h / 2));
    const cost = off / Math.hypot(w, h) + (CUT_WEIGHT * cut(x, y)) / detail;
    if (cost >= lowest) continue;
    lowest = cost;
    chosen = { x: clamp(x / width, 1 - view.width), y: clamp(y / height, 1 - view.height) };
  }
  return chosen;
}
