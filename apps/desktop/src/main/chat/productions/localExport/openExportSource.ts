import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { LocalExportError } from './LocalExportError';

/** Opens a regular file from a path already located by main. The caller owns the handle. */
export async function openExportSource(path: string, size: number): Promise<FileHandle> {
  const before = await lstat(path);
  const changed = () => new LocalExportError('A file needed for this export has changed. Try again.');
  if (!before.isFile() || before.size !== size || (await realpath(path)) !== path) throw changed();

  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.size !== size || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw changed();
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}
