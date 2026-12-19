import type { BobResult } from '@shared/bob';

/**
 * The run the Bob place last had open, per signed-in account, so leaving the place (or the app)
 * mid-read and coming back reopens it. Same blocked-storage fallback as places.ts.
 */
const STORAGE_KEY = 'b4m.bob.openRun';
export type OpenRun = { openId: string; url?: string };
export type OpenRunResult = BobResult<OpenRun>;
const pendingStarts = new Map<string, Promise<OpenRunResult>>();

export function readPendingRunStart(accountKey: string): Promise<OpenRunResult> | undefined {
  return pendingStarts.get(accountKey);
}

/** Keep an in-flight submission with its account when the Bob place unmounts. */
export function startRememberedRun(accountKey: string, start: () => Promise<OpenRunResult>): Promise<OpenRunResult> {
  if (pendingStarts.has(accountKey)) {
    return Promise.resolve({ ok: false, kind: 'failed', error: 'Bob is already starting a request.' });
  }
  const pending = Promise.resolve()
    .then(start)
    .then(result => {
      if (result.ok) writeOpenRun(accountKey, result.openId);
      return result;
    })
    .finally(() => pendingStarts.delete(accountKey));
  pendingStarts.set(accountKey, pending);
  return pending;
}

function readAll(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      )
    );
  } catch {
    return {};
  }
}

export function readOpenRun(accountKey: string): string | null {
  return readAll()[accountKey] ?? null;
}

export function writeOpenRun(accountKey: string, runId: string | null): void {
  const all = readAll();
  if (runId) all[accountKey] = runId;
  else delete all[accountKey];
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Kept in the place's own state for this run; only the next launch loses it.
  }
}
