import { Jimp } from 'jimp';
import { describe, it, expect } from 'vitest';
import { ensureImageWithinDimensionLimit } from './imageResize';

/** Claude's documented per-image limit, measured on the base64 payload. */
const MAX_BASE64_LENGTH = 5 * 1024 * 1024;

/** Incompressible RGB noise (seeded xorshift), the worst case for every encoder. */
function noiseImage(width: number, height: number) {
  const image = new Jimp({ width, height, color: 0x000000ff });
  const { data } = image.bitmap;
  let seed = 0x9e3779b9;
  for (let i = 0; i < data.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    data[i] = i % 4 === 3 ? 0xff : seed & 0xff;
  }
  return image;
}

async function resizeNoise(mime: 'image/jpeg' | 'image/png') {
  const source = noiseImage(2400, 1800);
  const input =
    mime === 'image/jpeg' ? await source.getBuffer(mime, { quality: 75 }) : await source.getBuffer('image/png');
  const output = await ensureImageWithinDimensionLimit(input);
  if (!output) throw new Error('expected a resized image');
  return { output, image: await Jimp.read(output) };
}

describe('ensureImageWithinDimensionLimit size limit', () => {
  it('keeps a noisy JPEG within the limit at the full target dimensions', async () => {
    const { output, image } = await resizeNoise('image/jpeg');

    expect(output.toString('base64').length).toBeLessThanOrEqual(MAX_BASE64_LENGTH);
    expect(image.mime).toBe('image/jpeg');
    expect(image.bitmap.width).toBe(2000);
    expect(image.bitmap.height).toBe(1500);
  }, 60_000);

  it('shrinks a lossless image until it fits, without changing its format', async () => {
    const { output, image } = await resizeNoise('image/png');

    expect(output.toString('base64').length).toBeLessThanOrEqual(MAX_BASE64_LENGTH);
    expect(image.mime).toBe('image/png');
    expect(image.bitmap.width).toBeLessThan(2000);
    expect(image.bitmap.width / image.bitmap.height).toBeCloseTo(4 / 3, 2);
  }, 60_000);
});
