import { dialog } from 'electron';
import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { readRegularFile, sniffImageMime } from './imageFile';
import { MediaApiClient } from './MediaApiClient';

export { readRegularFile, sniffImageMime };

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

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
  const bytes = await readRegularFile(path, MAX_IMAGE_BYTES, {
    tooBig: 'Choose an image up to 20 MB.',
    changed: 'The image changed. Select it again.',
  });
  if (!(await options.stillCurrent())) throw new Error('Session changed.');
  const mime = sniffImageMime(bytes);
  if (!mime) throw new Error('Choose a PNG, JPEG, or WebP image.');
  const uploaded = await new MediaApiClient(options.api).uploadFile(basename(path), mime, bytes);
  if (!(await options.stillCurrent())) throw new Error('Account changed.');
  return { fileId: uploaded.id, name: basename(path) };
}
