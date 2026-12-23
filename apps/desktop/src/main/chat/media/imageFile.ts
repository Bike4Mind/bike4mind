import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export function sniffImageMime(bytes: Buffer): ImageMime | null {
  if (bytes[0] === 0x89 && bytes.subarray(1, 4).toString() === 'PNG') return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

/** Pixel size from the start of a PNG, JPEG or WebP file; undefined when the header is not there. */
export function imageSize(bytes: Buffer): { width: number; height: number } | undefined {
  const mime = sniffImageMime(bytes);
  if (mime === 'image/png' && bytes.length >= 24) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (mime === 'image/webp' && bytes.length >= 30) {
    const format = bytes.toString('latin1', 12, 16);
    if (format === 'VP8X') return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    if (format === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    if (format === 'VP8L') {
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  if (mime === 'image/jpeg') {
    for (let at = 2; at + 9 <= bytes.length && bytes[at] === 0xff;) {
      const marker = bytes[at + 1]!;
      // SOF0-SOF15 carry the size; C4, C8 and CC share the range but are other segments.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      }
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  return undefined;
}

/** Reads a regular file the user picked: no symlink follow, a size cap, and refused if it changes mid-read. */
export async function readRegularFile(
  path: string,
  maxBytes: number,
  messages: { tooBig: string; changed: string }
): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > maxBytes) throw new Error(messages.tooBig);
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await file.read(bytes, length, bytes.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length !== info.size) throw new Error(messages.changed);
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}
