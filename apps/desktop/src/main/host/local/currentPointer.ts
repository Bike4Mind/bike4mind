import { open, readFile, rename, unlink } from 'node:fs/promises';
import { z } from 'zod';
import { isHostVersion } from '../remote/install/hostArtifact';

/**
 * `current.json`: which installed version is active, and which one was before it (kept by the
 * prune rule). Written to a temporary file, flushed, then renamed over the old one, so a reader
 * sees the old pointer or the new one and never half of either.
 */

const hostVersion = z.string().refine(isHostVersion, 'not a host version');
const pointerSchema = z.object({
  schema: z.literal(1),
  version: hostVersion,
  previous: hostVersion.nullable(),
});
export type CurrentPointer = z.infer<typeof pointerSchema>;

/** `absent`: no pointer; `unreadable`: a file that is not a pointer (never one of ours, since writes are atomic). */
export type PointerRead = { state: 'absent' } | { state: 'unreadable' } | { state: 'present'; pointer: CurrentPointer };

export async function readCurrentPointer(path: string): Promise<PointerRead> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    throw error;
  }
  try {
    const parsed = pointerSchema.safeParse(JSON.parse(raw));
    return parsed.success ? { state: 'present', pointer: parsed.data } : { state: 'unreadable' };
  } catch {
    return { state: 'unreadable' };
  }
}

/** Replaces the pointer at `path` whole; `token` names this writer's temporary file. */
export async function writeCurrentPointer(path: string, pointer: CurrentPointer, token: string): Promise<void> {
  const temporary = `${path}.${token}.tmp`;
  const content = `${JSON.stringify(pointerSchema.parse(pointer))}\n`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}
