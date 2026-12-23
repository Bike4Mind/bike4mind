import { realpath } from 'node:fs/promises';
import { readRegularFile, sniffImageMime, type ImageMime } from '../media/imageFile';
import { isInsideFolder } from './projectScan';

export const MAX_PROJECT_IMAGE_BYTES = 20 * 1024 * 1024;

/** Reads a folder image only if it still resolves inside the folder; O_NOFOLLOW refuses a symlink swapped in since. */
export async function readProjectImage(
  folder: string,
  imagePath: string,
  what: string
): Promise<{ path: string; bytes: Buffer; mime: ImageMime }> {
  const root = await realpath(folder);
  const path = await realpath(imagePath);
  if (!isInsideFolder(root, path)) throw new Error(`the ${what} is outside the linked folder.`);
  const bytes = await readRegularFile(path, MAX_PROJECT_IMAGE_BYTES, {
    tooBig: `the ${what} is empty or over 20 MB.`,
    changed: `the ${what} changed while it was read.`,
  });
  const mime = sniffImageMime(bytes);
  if (!mime) throw new Error(`the ${what} is not a PNG, JPEG or WebP image.`);
  return { path, bytes, mime };
}
