import { crc32 } from 'node:zlib';

export type EmailImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export const EMAIL_IMAGE_MIME_TYPES: readonly EmailImageMime[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export const isEmailImageMime = (value: string): value is EmailImageMime =>
  (EMAIL_IMAGE_MIME_TYPES as readonly string[]).includes(value);

const startsWithBytes = (buf: Buffer, bytes: number[], offset = 0): boolean =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);

const ascii = (text: string): number[] => [...text].map(c => c.charCodeAt(0));

/**
 * Identifies an email-safe raster image from its leading bytes. Returns null for anything else
 * (SVG, HTML, text renamed .png, truncated headers), so the stored type never comes from the client.
 */
export function detectEmailImageType(buf: Buffer): { mime: EmailImageMime; ext: string } | null {
  if (startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { mime: 'image/png', ext: 'png' };
  if (startsWithBytes(buf, [0xff, 0xd8, 0xff])) return { mime: 'image/jpeg', ext: 'jpg' };
  if (startsWithBytes(buf, ascii('GIF87a')) || startsWithBytes(buf, ascii('GIF89a'))) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  if (startsWithBytes(buf, ascii('RIFF')) && startsWithBytes(buf, ascii('WEBP'), 8)) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

const isPngComplete = (buf: Buffer): boolean => {
  let offset = 8;
  let sawHeader = false;
  let sawData = false;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > buf.length) return false;
    if (crc32(buf.subarray(offset + 4, offset + 8 + length)) !== buf.readUInt32BE(offset + 8 + length)) return false;
    if (!sawHeader) {
      if (type !== 'IHDR' || length !== 13) return false;
      if (buf.readUInt32BE(offset + 8) === 0 || buf.readUInt32BE(offset + 12) === 0) return false;
      sawHeader = true;
    }
    if (type === 'IDAT') sawData = true;
    if (type === 'IEND') return sawData;
    offset = end;
  }
  return false;
};

const isSofMarker = (m: number): boolean => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

const isJpegComplete = (buf: Buffer): boolean => {
  let offset = 2;
  let sawFrame = false;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) return false;
    const marker = buf[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = buf.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > buf.length) return false;
    if (isSofMarker(marker)) {
      if (length < 7 || buf.readUInt16BE(offset + 5) === 0 || buf.readUInt16BE(offset + 7) === 0) return false;
      sawFrame = true;
    }
    if (marker === 0xda) {
      // Entropy-coded data follows the scan header; a whole file ends with the EOI marker.
      const scanStart = offset + 2 + length;
      return sawFrame && buf.length >= scanStart + 2 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
    }
    offset += 2 + length;
  }
  return false;
};

const skipGifSubBlocks = (buf: Buffer, start: number): number => {
  let offset = start;
  while (offset < buf.length) {
    const size = buf[offset];
    if (size === 0) return offset + 1;
    offset += 1 + size;
  }
  return -1;
};

const isGifComplete = (buf: Buffer): boolean => {
  if (buf.length < 13 || buf.readUInt16LE(6) === 0 || buf.readUInt16LE(8) === 0) return false;
  const colorTableSize = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);
  let offset = 13 + colorTableSize(buf[10]);
  let sawImage = false;
  while (offset < buf.length) {
    const introducer = buf[offset];
    if (introducer === 0x3b) return sawImage;
    if (introducer === 0x21) {
      if (offset + 2 > buf.length) return false;
      offset = skipGifSubBlocks(buf, offset + 2);
    } else if (introducer === 0x2c) {
      if (offset + 11 > buf.length) return false;
      offset = skipGifSubBlocks(buf, offset + 11 + colorTableSize(buf[offset + 9]));
      sawImage = true;
    } else {
      return false;
    }
    if (offset < 0) return false;
  }
  return false;
};

// Calls visit for each chunk in [start, end); false if a chunk runs past end or visit rejects it.
const walkRiffChunks = (
  buf: Buffer,
  start: number,
  end: number,
  visit: (fourcc: string, dataStart: number, size: number) => boolean
): boolean => {
  let offset = start;
  while (offset + 8 <= end) {
    const fourcc = buf.toString('latin1', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (offset + 8 + size > end) return false;
    if (!visit(fourcc, offset + 8, size)) return false;
    offset += 8 + size + (size % 2);
  }
  return offset >= end;
};

const isWebpBitstream = (fourcc: string): boolean => fourcc === 'VP8 ' || fourcc === 'VP8L';

// An animated WebP holds each frame in an ANMF chunk: a 16-byte frame header, then the frame's own chunks.
const ANMF_HEADER_BYTES = 16;

const isWebpFrameComplete = (buf: Buffer, dataStart: number, size: number): boolean => {
  let sawBitstream = false;
  const chunksOk = walkRiffChunks(buf, dataStart + ANMF_HEADER_BYTES, dataStart + size, fourcc => {
    if (isWebpBitstream(fourcc)) sawBitstream = true;
    return true;
  });
  return chunksOk && sawBitstream;
};

const isWebpComplete = (buf: Buffer): boolean => {
  const riffEnd = 8 + buf.readUInt32LE(4);
  if (riffEnd > buf.length) return false;
  let sawBitstream = false;
  const chunksOk = walkRiffChunks(buf, 12, riffEnd, (fourcc, dataStart, size) => {
    if (fourcc === 'ANMF') {
      if (!isWebpFrameComplete(buf, dataStart, size)) return false;
      sawBitstream = true;
    } else if (isWebpBitstream(fourcc)) {
      sawBitstream = true;
    }
    return true;
  });
  return chunksOk && sawBitstream;
};

/**
 * Walks the container structure of an image detectEmailImageType already identified, so a file cut short
 * or with a broken chunk is rejected before it is stored permanently. Not a full decode: pixel data inside
 * well-formed chunks is not checked (PNG chunks are CRC-checked).
 */
export function isCompleteEmailImage(buf: Buffer, mime: EmailImageMime): boolean {
  switch (mime) {
    case 'image/png':
      return isPngComplete(buf);
    case 'image/jpeg':
      return isJpegComplete(buf);
    case 'image/gif':
      return isGifComplete(buf);
    case 'image/webp':
      return isWebpComplete(buf);
  }
}
