import { link, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { isProcessAlive } from '../../../host/headless/daemonFiles';

/**
 * One install at a time on this computer, across Desktop processes: `install.lock` is created with
 * the `wx` flag, so exactly one creator wins, and records its pid. A lock whose process is gone,
 * or that is older than STALE_MS, was abandoned and is cleared; a live one is waited for.
 */

/** After this long a lock counts as abandoned even if its pid was reused, in ms. Matches INSTALL_LOCK_STALE_SECONDS. */
export const INSTALL_LOCK_STALE_MS = 600_000;
/** A lock file with no readable record, younger than this, is still being written, in ms. */
const UNREADABLE_GRACE_MS = 5_000;
const POLL_MS = 100;

type LockRecord = { pid: number; token: string; startedAt: number };

export type InstallLock = { release(): Promise<void> };

/** A live lock held past the wait; `holderPid` is its process, when its record could be read. */
export class InstallLockHeldError extends Error {
  constructor(readonly holderPid: number | null) {
    super(
      holderPid === null ? 'Another install holds the lock' : `Another install (process ${holderPid}) holds the lock`
    );
    this.name = 'InstallLockHeldError';
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function parse(raw: string): LockRecord | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const { pid, token, startedAt } = value as Record<string, unknown>;
    if (typeof pid !== 'number' || typeof token !== 'string' || typeof startedAt !== 'number') return null;
    return { pid, token, startedAt };
  } catch {
    return null;
  }
}

async function isAbandoned(path: string, raw: string, now: number): Promise<boolean> {
  const record = parse(raw);
  if (record) return !isProcessAlive(record.pid) || now - record.startedAt > INSTALL_LOCK_STALE_MS;
  const modified = await stat(path).then(
    found => found.mtimeMs,
    () => now
  );
  return now - modified > UNREADABLE_GRACE_MS;
}

/**
 * Moves an abandoned lock aside and keeps it gone only if it is still the abandoned one, so a
 * fresh lock another installer took meanwhile is put back rather than deleted (as daemonFiles.ts
 * does for the daemon's own lock).
 */
async function discard(path: string, stale: string, token: string): Promise<void> {
  const aside = `${path}.${token}`;
  try {
    await rename(path, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    if ((await readText(aside)) === stale) return;
    await link(aside, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await unlink(aside).catch(() => undefined);
  }
}

/**
 * Takes the install lock at `path`, waiting up to `waitMs` for a live one; rejects with
 * InstallLockHeldError when it is still held then.
 */
export async function acquireInstallLock(
  path: string,
  options: { token: string; waitMs: number; now?: () => number }
): Promise<InstallLock> {
  const now = options.now ?? Date.now;
  const record: LockRecord = { pid: process.pid, token: options.token, startedAt: now() };
  const raw = `${JSON.stringify(record)}\n`;
  const deadline = now() + options.waitMs;
  for (;;) {
    try {
      await writeFile(path, raw, { flag: 'wx', mode: 0o600 });
      return {
        release: async () => {
          if ((await readText(path)) === raw) await unlink(path).catch(() => undefined);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const held = await readText(path);
    if (held === null) continue;
    if (await isAbandoned(path, held, now())) {
      await discard(path, held, options.token);
      continue;
    }
    if (now() >= deadline) throw new InstallLockHeldError(parse(held)?.pid ?? null);
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}
