import { z } from 'zod';

/*
 * Making a folder on the host from its folder picker (since 1.6, host capability `folderCreate`).
 * One new directory inside an existing one, never recursive and never over an existing entry; a
 * refusal fails with pathUnavailable, whose `reason` says why. The host trims `name` and answers
 * with the absolute path it created, so a client never builds a host path itself.
 */
const MAX_FOLDER_NAME_BYTES = 255;

/**
 * One path segment the host may create: no separators or NUL, not "." or "..", and within the
 * 255-byte name limit of macOS and Linux file systems. Shared by the host and the picker.
 */
export function isValidFolderName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\\0]/.test(name) &&
    new TextEncoder().encode(name).length <= MAX_FOLDER_NAME_BYTES
  );
}

export const folderMethods = {
  'fs/createDirectory': {
    params: z.strictObject({ parent: z.string().min(1).max(4096), name: z.string().min(1).max(255) }),
    result: z.strictObject({ path: z.string() }),
  },
} as const;
