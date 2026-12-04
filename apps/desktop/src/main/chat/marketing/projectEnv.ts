import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

// Later files win: `.env.local` overrides `.env`, as most dev servers resolve them.
const ENV_FILES = ['.env', '.env.local'] as const;
/** An env file is a few lines; anything larger is refused rather than read into memory. */
export const MAX_ENV_FILE_BYTES = 1024 * 1024;
const LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** The file's text, or null when it does not exist; refused when it is over MAX_ENV_FILE_BYTES. */
async function readEnvFile(path: string, name: string): Promise<string | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
  try {
    // Sized on the open handle, so the file checked is the file read.
    const { size } = await handle.stat();
    if (size > MAX_ENV_FILE_BYTES) {
      throw new Error(`${name} is larger than ${MAX_ENV_FILE_BYTES} bytes, so it was not read.`);
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

function unquote(raw: string): string {
  const quote = raw.charAt(0);
  if ((quote === '"' || quote === "'") && raw.length >= 2 && raw.endsWith(quote)) return raw.slice(1, -1);
  // Unquoted: a " #" starts a comment.
  const comment = raw.search(/\s#/);
  return (comment === -1 ? raw : raw.slice(0, comment)).trim();
}

/**
 * Values for exactly the `names` asked for (login credentials named by env var in the brand file),
 * read from the product's `.env` and `.env.local`. Every other key is never kept, and no value is
 * ever logged. A name in neither file is absent from the result.
 */
export async function readProjectEnv(root: string, names: readonly string[]): Promise<Record<string, string>> {
  const wanted = new Set(names);
  const found = new Map<string, string>();
  for (const file of ENV_FILES) {
    const text = await readEnvFile(join(root, file), file);
    if (text === null) continue;
    for (const line of text.split(/\r?\n/)) {
      const match = LINE.exec(line.trim());
      if (!match?.[1] || !wanted.has(match[1])) continue;
      found.set(match[1], unquote((match[2] ?? '').trim()));
    }
  }
  return Object.fromEntries(found);
}
