import { describe, it, expect } from 'vitest';
import { detectEmailImageType, isEmailImageMime } from './emailAssetImage';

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

describe('isEmailImageMime', () => {
  it('accepts only the four raster types', () => {
    expect(['image/png', 'image/jpeg', 'image/gif', 'image/webp'].every(isEmailImageMime)).toBe(true);
    expect(['image/svg+xml', 'text/plain', 'image/jpg', ''].some(isEmailImageMime)).toBe(false);
  });
});
