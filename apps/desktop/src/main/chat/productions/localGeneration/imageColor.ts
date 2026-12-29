import { sceneColors } from './sceneStyle';

/** The main colour of an image file as #rrggbb, or undefined when it cannot be decoded. */
export type ImageColorReader = (path: string) => Promise<string | undefined>;

const SAMPLE_PX = 48;

/** The most common colour in BGRA pixels, averaged over near matches; transparent pixels are skipped. */
export function mainColor(bgra: Uint8Array): string | undefined {
  const buckets = new Map<number, { count: number; sum: [number, number, number] }>();
  for (let i = 0; i + 3 < bgra.length; i += 4) {
    if (bgra[i + 3]! < 128) continue;
    const [r, g, b] = [bgra[i + 2]!, bgra[i + 1]!, bgra[i]!];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bucket = buckets.get(key) ?? { count: 0, sum: [0, 0, 0] };
    bucket.count++;
    bucket.sum[0] += r;
    bucket.sum[1] += g;
    bucket.sum[2] += b;
    buckets.set(key, bucket);
  }
  const top = [...buckets.values()].reduce<{ count: number; sum: number[] } | undefined>(
    (best, bucket) => (!best || bucket.count > best.count ? bucket : best),
    undefined
  );
  if (!top) return undefined;
  return `#${top.sum
    .map(total =>
      Math.round(total / top.count)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;
}

export const readImageColor: ImageColorReader = async path => {
  // Loaded on use: the generators are also imported outside Electron.
  const { nativeImage } = await import('electron');
  const image = nativeImage.createFromPath(path);
  if (image.isEmpty()) return undefined;
  return mainColor(image.resize({ width: SAMPLE_PX, height: SAMPLE_PX }).toBitmap());
};

/** The shot image's main colour, read only when the brand has no colours of its own. */
export async function shotImageColor(
  brandColors: readonly string[],
  path: string | undefined,
  read: ImageColorReader | undefined
): Promise<string | undefined> {
  if (!path || !read || sceneColors(brandColors).length > 0) return undefined;
  return read(path).catch(() => undefined);
}
