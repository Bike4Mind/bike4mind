import { dialog } from 'electron';
import { realpath, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { ProductionContextAdded } from '@shared/productions';
import { setLinkedFolder } from '../productions/linkedFolder';
import { MediaApiClient } from './MediaApiClient';
import { readRegularFile, sniffImageMime } from './uploadPickedImage';

const MAX_CONTEXT_BYTES = 25 * 1024 * 1024;
export const MAX_CONTEXT_PATHS = 50;
const TEXT_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
};
// ISO-BMFF major brands that are video. HEIC, AVIF and M4A share the `ftyp` box but are not.
const VIDEO_BRANDS = new Set(['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'qt  ']);

/** The type a file's own bytes show (images, PDF, MP4/MOV, WebM, plain text); null for anything else. */
export function sniffContextMime(bytes: Buffer, name: string): string | null {
  const image = sniffImageMime(bytes);
  if (image) return image;
  if (bytes.subarray(0, 4).toString() === '%PDF') return 'application/pdf';
  if (bytes.subarray(4, 8).toString() === 'ftyp') {
    if (!VIDEO_BRANDS.has(bytes.subarray(8, 12).toString('latin1'))) return null;
    return extname(name).toLowerCase() === '.mov' ? 'video/quicktime' : 'video/mp4';
  }
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm';
  const text = TEXT_TYPES[extname(name).toLowerCase()];
  if (text && !bytes.subarray(0, 4096).includes(0)) return text;
  return null;
}

/** One native dialog for files and folders; null when cancelled. */
export async function pickContextPaths(title: string): Promise<string[] | null> {
  const picked = await dialog.showOpenDialog({
    title,
    buttonLabel: 'Add',
    message:
      "Selected files are uploaded to your account. A selected folder is not, but the director's model can be sent text and images from it.",
    properties: ['openFile', 'openDirectory', 'multiSelections'],
  });
  return picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths;
}

/**
 * Uploads each picked file to the user's Files and links a picked folder to the production. A file that fails
 * its guards is skipped and reported; `stillCurrent` is checked around every wait, as in pickAndUploadImage.
 */
export async function addContextPaths(options: {
  api: ConstructorParameters<typeof MediaApiClient>[0];
  productionId: string;
  paths: readonly string[];
  stillCurrent: () => boolean | Promise<boolean>;
}): Promise<ProductionContextAdded> {
  const added: ProductionContextAdded = { files: [], folder: null, skipped: [] };
  const client = new MediaApiClient(options.api);
  for (const picked of options.paths.slice(0, MAX_CONTEXT_PATHS)) {
    if (!(await options.stillCurrent())) throw new Error('Account changed.');
    const name = basename(picked);
    try {
      const path = await realpath(picked);
      if ((await stat(path)).isDirectory()) {
        setLinkedFolder(options.productionId, path);
        added.folder = path;
        continue;
      }
      const bytes = await readRegularFile(path, MAX_CONTEXT_BYTES, {
        tooBig: 'Choose a file up to 25 MB.',
        changed: 'The file changed. Select it again.',
      });
      const mime = sniffContextMime(bytes, name);
      if (!mime) throw new Error('Only images, video, PDF and text files can be added.');
      const uploaded = await client.uploadFile(name, mime, bytes);
      if (!(await options.stillCurrent())) throw new Error('Account changed.');
      added.files.push({ fileId: uploaded.id, name, image: mime.startsWith('image/') });
    } catch (error) {
      if (error instanceof Error && error.message === 'Account changed.') throw error;
      added.skipped.push({ name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const extra of options.paths.slice(MAX_CONTEXT_PATHS)) {
    added.skipped.push({ name: basename(extra), reason: `Add up to ${MAX_CONTEXT_PATHS} at a time.` });
  }
  return added;
}
