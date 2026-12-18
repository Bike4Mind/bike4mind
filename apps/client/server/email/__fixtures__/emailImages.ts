import { crc32, deflateSync } from 'node:zlib';

const pngChunk = (type: string, data: Buffer): Buffer => {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_HEADER = pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]));
const PNG_DATA = pngChunk('IDAT', deflateSync(Buffer.from([0, 0])));
const PNG_END = pngChunk('IEND', Buffer.alloc(0));

/** A 1x1 grayscale PNG; with `totalBytes`, padded to that exact size by an ancillary chunk. */
export const makePng = (totalBytes?: number): Buffer => {
  const parts = [PNG_SIGNATURE, PNG_HEADER, PNG_DATA];
  if (totalBytes !== undefined) {
    const base = parts.reduce((n, p) => n + p.length, 0) + PNG_END.length;
    parts.push(pngChunk('abCd', Buffer.alloc(totalBytes - base - 12)));
  }
  return Buffer.concat([...parts, PNG_END]);
};

// SOI, SOF0 for 1x1 with one component, SOS, one byte of scan data, EOI.
export const makeJpeg = (): Buffer =>
  Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08,
    0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9,
  ]);

// 1x1 GIF89a with a two-color global table, one image block and the trailer.
export const makeGif = (): Buffer =>
  Buffer.concat([
    Buffer.from('GIF89a', 'latin1'),
    Buffer.from([0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00]),
    Buffer.from([0, 0, 0, 0xff, 0xff, 0xff]),
    Buffer.from([0x2c, 0, 0, 0, 0, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00]),
    Buffer.from([0x3b]),
  ]);

// RIFF/WEBP container holding one odd-sized VP8L chunk plus its pad byte.
export const makeWebp = (): Buffer =>
  Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    Buffer.from([18, 0, 0, 0]),
    Buffer.from('WEBPVP8L', 'latin1'),
    Buffer.from([5, 0, 0, 0]),
    Buffer.from([0x2f, 0, 0, 0, 0, 0]),
  ]);

// Two-frame 2x2 animated WebP (VP8X, ANIM, then one VP8L per ANMF frame), encoded by libwebp img2webp.
export const makeAnimatedWebp = (): Buffer =>
  Buffer.from(
    'UklGRoQAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAAJWUDhMDwAAAC8BQAAABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAABWUDhMDwAAAC8BQAAABxDR//4HIqL/AQA=',
    'base64'
  );

// Two-frame 2x2 animated GIF (looping extension, a graphic control block per frame), encoded by Pillow.
export const makeAnimatedGif = (): Buffer =>
  Buffer.from(
    'R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQACgAAACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7',
    'base64'
  );
