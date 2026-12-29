import { Jimp } from 'jimp';
import sharp from 'sharp';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { ensureImageWithinDimensionLimit } from './imageResize';

const solidJpeg = (width: number, height: number, orientation?: number) => {
  const image = sharp({ create: { width, height, channels: 3, background: '#808080' } }).jpeg();
  return (orientation ? image.withMetadata({ orientation }) : image).toBuffer();
};

describe('ensureImageWithinDimensionLimit memory use', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('sharp');
    vi.resetModules();
  });

  it('returns an image already within the limit without decoding it', async () => {
    const input = await solidJpeg(2000, 2000);
    const read = vi.spyOn(Jimp, 'read');

    await expect(ensureImageWithinDimensionLimit(input)).resolves.toBe(input);
    expect(read).not.toHaveBeenCalled();
  });

  it('resizes a JPEG without the jimp decoder, applying its EXIF orientation', async () => {
    const input = await solidJpeg(2400, 1800, 6);
    const read = vi.spyOn(Jimp, 'read');

    const output = await ensureImageWithinDimensionLimit(input);

    expect(read).not.toHaveBeenCalled();
    await expect(sharp(output!).metadata()).resolves.toMatchObject({ format: 'jpeg', width: 1500, height: 2000 });
  });

  it('falls back to jimp when sharp cannot be loaded', async () => {
    const input = await solidJpeg(2400, 1800);
    vi.doMock('sharp', () => {
      throw new Error('not installed');
    });

    const output = await ensureImageWithinDimensionLimit(input);

    await expect(Jimp.read(output!)).resolves.toMatchObject({ bitmap: { width: 2000, height: 1500 } });
  });
});
