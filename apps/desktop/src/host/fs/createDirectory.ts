import { mkdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { expandHome, failureReason, type BrowseFailureReason } from './browseDirectory';

export type CreateDirectoryFailureReason = BrowseFailureReason | 'invalidName' | 'exists';

export type CreateDirectoryResult =
  { ok: true; path: string } | { ok: false; reason: CreateDirectoryFailureReason; path: string };

/** One path segment: no separators or NUL, and not a name that points at an existing folder. */
export function isValidFolderName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

/**
 * Makes the folder `name` inside `parent`, which must already exist (`~` and relative parents are
 * taken from the home directory, as in browseDirectory). Never recursive and never over an
 * existing entry. Resolves to the created absolute path, with the parent's links resolved.
 */
export async function createDirectory(
  parent: string,
  name: string,
  options: { homeDirectory: string }
): Promise<CreateDirectoryResult> {
  const requested = expandHome(parent.trim() || '~', options.homeDirectory);
  const folderName = name.trim();
  if (!isValidFolderName(folderName)) return { ok: false, reason: 'invalidName', path: requested };
  let resolvedParent: string;
  try {
    resolvedParent = await realpath(requested);
    if (!(await stat(resolvedParent)).isDirectory()) return { ok: false, reason: 'notDirectory', path: resolvedParent };
  } catch (error) {
    const reason = failureReason(error);
    if (!reason) throw error;
    return { ok: false, reason, path: requested };
  }

  const path = join(resolvedParent, folderName);
  try {
    await mkdir(path);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'EEXIST') return { ok: false, reason: 'exists', path };
    if (code === 'ENAMETOOLONG') return { ok: false, reason: 'invalidName', path: resolvedParent };
    const reason = failureReason(error);
    if (!reason) throw error;
    return { ok: false, reason, path };
  }
  return { ok: true, path };
}
