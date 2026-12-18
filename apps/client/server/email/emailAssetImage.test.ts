import { describe, it, expect } from 'vitest';
import { detectEmailImageType, isCompleteEmailImage, isEmailImageMime, type EmailImageMime } from './emailAssetImage';
import { makeAnimatedGif, makeAnimatedWebp, makeGif, makeJpeg, makePng, makeWebp } from './__fixtures__/emailImages';

const bytes = (...parts: Array<number[] | string>) =>
  Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));

describe('detectEmailImageType', () => {
  it.each([
    ['png', bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'rest'), 'image/png', 'png'],
    ['jpeg', bytes([0xff, 0xd8, 0xff, 0xe0], 'rest'), 'image/jpeg', 'jpg'],
    ['gif87a', bytes('GIF87a', 'rest'), 'image/gif', 'gif'],
    ['gif89a', bytes('GIF89a', 'rest'), 'image/gif', 'gif'],
    ['webp', bytes('RIFF', [0x24, 0, 0, 0], 'WEBPVP8 '), 'image/webp', 'webp'],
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
  ])('rejects %s', (_name, buf) => {
    expect(detectEmailImageType(buf)).toBeNull();
  });
});

describe('isCompleteEmailImage', () => {
  const whole: Array<[EmailImageMime, Buffer]> = [
    ['image/png', makePng()],
    ['image/jpeg', makeJpeg()],
    ['image/gif', makeGif()],
    ['image/webp', makeWebp()],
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

  it('rejects a WebP whose RIFF size runs past the file', () => {
    const webp = makeWebp();
    webp.writeUInt32LE(40, 4);
    expect(isCompleteEmailImage(webp, 'image/webp')).toBe(false);
  });
});

describe('isCompleteEmailImage with animated images', () => {
  const animated: Array<[EmailImageMime, Buffer]> = [
    ['image/webp', makeAnimatedWebp()],
    ['image/gif', makeAnimatedGif()],
  ];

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
  it('rejects an animated WebP whose frame holds a chunk running past the frame', () => {
    const webp = makeAnimatedWebp();
    const frame = webp.indexOf('ANMF');
    const frameEnd = frame + 8 + webp.readUInt32LE(frame + 4);
    const overrun = Buffer.concat([Buffer.from('XTRA', 'latin1'), Buffer.from([20, 0, 0, 0]), Buffer.alloc(4)]);
    const bad = Buffer.concat([webp.subarray(0, frameEnd), overrun, webp.subarray(frameEnd)]);
    bad.writeUInt32LE(bad.length - 8, 4);
    bad.writeUInt32LE(frameEnd - frame - 8 + overrun.length, frame + 4);
    expect(isCompleteEmailImage(bad, 'image/webp')).toBe(false);
  });

  it('rejects an animated WebP frame with no bitstream chunk', () => {
    const webp = makeAnimatedWebp();
    webp.write('XXXX', webp.lastIndexOf('VP8L'), 'latin1');
    expect(isCompleteEmailImage(webp, 'image/webp')).toBe(false);
  });

  it('rejects an ANMF chunk shorter than its frame header', () => {
    const webp = makeAnimatedWebp();
    const frame = webp.lastIndexOf('ANMF');
    const short = Buffer.from(webp.subarray(0, frame + 8 + 8));
    short.writeUInt32LE(short.length - 8, 4);
    short.writeUInt32LE(8, frame + 4);
    expect(isCompleteEmailImage(short, 'image/webp')).toBe(false);
  });
});

describe('isEmailImageMime', () => {
  it('accepts only the four raster types', () => {
    expect(['image/png', 'image/jpeg', 'image/gif', 'image/webp'].every(isEmailImageMime)).toBe(true);
    expect(['image/svg+xml', 'text/plain', 'image/jpg', ''].some(isEmailImageMime)).toBe(false);
  });
});
