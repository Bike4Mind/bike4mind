import { dialog } from 'electron';
import { open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename } from 'node:path';
import { MediaApiClient } from './MediaApiClient';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export function sniffImageMime(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (bytes[0] === 0x89 && bytes.subarray(1, 4).toString() === 'PNG') return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Asks for one PNG, JPEG or WebP image in the native dialog and uploads it to the user's Files.
 * Null when the dialog is cancelled. `stillCurrent` is checked after each wait, so an account or
 * session change in between never uploads to, or reports back into, the wrong place.
 */
export async function pickAndUploadImage(options: {
  api: ConstructorParameters<typeof MediaApiClient>[0];
  title: string;
  stillCurrent: () => boolean | Promise<boolean>;
}): Promise<{ fileId: string; name: string } | null> {
  const picked = await dialog.showOpenDialog({
    title: options.title,
    buttonLabel: 'Upload image',
    message: 'The selected image is uploaded to your account.',
    properties: ['openFile'],
    filters: [{ name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  });
  if (picked.canceled || !picked.filePaths[0]) return null;
  if (!(await options.stillCurrent())) throw new Error('Account changed.');
  // The native-dialog pick is the user's consent, so this upload is not checked against folder grants
  // (those scope the agent, in any session). O_NOFOLLOW still refuses a symlink swapped in after the pick.
  const path = await realpath(picked.filePaths[0]);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > MAX_IMAGE_BYTES) throw new Error('Choose an image up to 20 MB.');
    bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await file.read(bytes, length, bytes.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length !== info.size) throw new Error('The image changed. Select it again.');
    bytes = bytes.subarray(0, length);
  } finally {
    await file.close();
  }
  if (!(await options.stillCurrent())) throw new Error('Session changed.');
  const mime = sniffImageMime(bytes);
  if (!mime) throw new Error('Choose a PNG, JPEG, or WebP image.');
  const uploaded = await new MediaApiClient(options.api).uploadFile(basename(path), mime, bytes);
  if (!(await options.stillCurrent())) throw new Error('Account changed.');
  return { fileId: uploaded.id, name: basename(path) };
}
