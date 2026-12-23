import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export function sniffImageMime(bytes: Buffer): ImageMime | null {
  if (bytes[0] === 0x89 && bytes.subarray(1, 4).toString() === 'PNG') return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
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
