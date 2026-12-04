import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Later files win: `.env.local` overrides `.env`, as most dev servers resolve them.
const ENV_FILES = ['.env', '.env.local'] as const;
const LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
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
    let text: string;
    try {
      text = await readFile(join(root, file), 'utf8');
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
    for (const line of text.split(/\r?\n/)) {
      const match = LINE.exec(line.trim());
      if (!match?.[1] || !wanted.has(match[1])) continue;
      found.set(match[1], unquote((match[2] ?? '').trim()));
    }
  }
  return Object.fromEntries(found);
}
