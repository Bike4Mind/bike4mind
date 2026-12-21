import { describe, it, expect } from 'vitest';
import {
  detectEmailImageType,
  emailImageDimensions,
  isCompleteEmailImage,
  isEmailImageMime,
  type EmailImageMime,
} from './emailAssetImage';
import { makeAnimatedGif, makeAnimatedWebp, makeGif, makeJpeg, makePng, makeWebp } from './__fixtures__/emailImages';

const bytes = (...parts: Array<number[] | string>) =>
  Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));

describe('detectEmailImageType', () => {
  it.each([
    ['png', bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'rest'), 'image/png', 'png'],
    ['jpeg', bytes([0xff, 0xd8, 0xff, 0xe0], 'rest'), 'image/jpeg', 'jpg'],
    ['gif87a', bytes('GIF87a', 'rest'), 'image/gif', 'gif'],
    ['gif89a', bytes('GIF89a', 'rest'), 'image/gif', 'gif'],
  ])('recognizes %s', (_name, buf, mime, ext) => {
    expect(detectEmailImageType(buf)).toEqual({ mime, ext });
  });

  it.each([
    ['empty', Buffer.alloc(0)],
    ['svg', bytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ['html', bytes('<!DOCTYPE html><html>')],
    ['text', bytes('just some text')],
    ['truncated png', bytes([0x89, 0x50, 0x4e, 0x47])],
    ['truncated jpeg', bytes([0xff, 0xd8])],
    ['truncated gif', bytes('GIF8')],
    ['truncated webp', bytes('RIFF', [0, 0, 0, 0], 'WEB')],
    ['riff that is not webp', bytes('RIFF', [0x24, 0, 0, 0], 'WAVEfmt ')],
    ['static webp', bytes('RIFF', [0x24, 0, 0, 0], 'WEBPVP8 ')],
    ['webp fixture', makeWebp()],
    ['animated webp', makeAnimatedWebp()],
  ])('rejects %s', (_name, buf) => {
    expect(detectEmailImageType(buf)).toBeNull();
  });
});

describe('isCompleteEmailImage', () => {
  const whole: Array<[EmailImageMime, Buffer]> = [
    ['image/png', makePng()],
    ['image/jpeg', makeJpeg()],
    ['image/gif', makeGif()],
  ];

  it.each(whole)('accepts a whole %s', (mime, buf) => {
    expect(detectEmailImageType(buf)?.mime).toBe(mime);
    expect(isCompleteEmailImage(buf, mime)).toBe(true);
  });

  it.each(whole)('rejects a %s cut short at every length that keeps its signature', (mime, buf) => {
    for (let len = 12; len < buf.length; len++) {
      const cut = buf.subarray(0, len);
      if (detectEmailImageType(cut)?.mime !== mime) continue;
      expect(isCompleteEmailImage(cut, mime), `length ${len}`).toBe(false);
    }
  });

  it('rejects a PNG whose image data was altered', () => {
    const png = makePng();
    png[png.length - 16] ^= 0xff;
    expect(isCompleteEmailImage(png, 'image/png')).toBe(false);
  });

  it('rejects a PNG with no image data chunk', () => {
    const png = makePng();
    const withoutData = Buffer.concat([png.subarray(0, 33), png.subarray(png.length - 12)]);
    expect(isCompleteEmailImage(withoutData, 'image/png')).toBe(false);
  });

  it('rejects a JPEG with no frame header', () => {
    const jpeg = makeJpeg();
    expect(isCompleteEmailImage(Buffer.concat([jpeg.subarray(0, 2), jpeg.subarray(15)]), 'image/jpeg')).toBe(false);
  });

  it('rejects a GIF with no image block', () => {
    const gif = makeGif();
    expect(isCompleteEmailImage(Buffer.concat([gif.subarray(0, 19), Buffer.from([0x3b])]), 'image/gif')).toBe(false);
  });
});

describe('isCompleteEmailImage with animated images', () => {
  const animated: Array<[EmailImageMime, Buffer]> = [['image/gif', makeAnimatedGif()]];

  it.each(animated)('accepts a two-frame %s', (mime, buf) => {
    expect(detectEmailImageType(buf)?.mime).toBe(mime);
    expect(isCompleteEmailImage(buf, mime)).toBe(true);
  });

  it.each(animated)('rejects a two-frame %s cut short at every length that keeps its signature', (mime, buf) => {
    for (let len = 12; len < buf.length; len++) {
      const cut = buf.subarray(0, len);
      if (detectEmailImageType(cut)?.mime !== mime) continue;
      expect(isCompleteEmailImage(cut, mime), `length ${len}`).toBe(false);
    }
  });

  // Adds a chunk after the first frame's bitstream that overruns that frame but still ends inside the file.
});

describe('isEmailImageMime', () => {
  it('accepts only the three raster types', () => {
    expect(['image/png', 'image/jpeg', 'image/gif'].every(isEmailImageMime)).toBe(true);
    expect(['image/webp', 'image/svg+xml', 'text/plain', 'image/jpg', ''].some(isEmailImageMime)).toBe(false);
  });
});

describe('emailImageDimensions', () => {
  it('reads a PNG IHDR', () => {
    const png = makePng();
    png.writeUInt32BE(1200, 16);
    png.writeUInt32BE(400, 20);
    expect(emailImageDimensions(png, 'image/png')).toEqual({ width: 1200, height: 400 });
  });

  it('reads a GIF logical screen', () => {
    const gif = makeGif();
    gif.writeUInt16LE(640, 6);
    gif.writeUInt16LE(80, 8);
    expect(emailImageDimensions(gif, 'image/gif')).toEqual({ width: 640, height: 80 });
  });

  it('reads the first JPEG frame header', () => {
    const jpeg = makeJpeg();
    jpeg.writeUInt16BE(300, 7);
    jpeg.writeUInt16BE(900, 9);
    expect(emailImageDimensions(jpeg, 'image/jpeg')).toEqual({ width: 900, height: 300 });
  });

  it('skips JPEG segments before the frame header', () => {
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
    const jpeg = makeJpeg();
    expect(emailImageDimensions(Buffer.concat([jpeg.subarray(0, 2), app0, jpeg.subarray(2)]), 'image/jpeg')).toEqual({
      width: 1,
      height: 1,
    });
  });

  it.each<[EmailImageMime, Buffer]>([
    ['image/png', makePng().subarray(0, 20)],
    ['image/gif', makeGif().subarray(0, 8)],
    ['image/jpeg', makeJpeg().subarray(0, 8)],
  ])('returns null for a truncated %s header', (mime, buf) => {
    expect(emailImageDimensions(buf, mime)).toBeNull();
  });

  it('returns null for a zero dimension', () => {
    const gif = makeGif();
    gif.writeUInt16LE(0, 6);
    expect(emailImageDimensions(gif, 'image/gif')).toBeNull();
  });
});
