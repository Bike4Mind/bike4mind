// sessionJoinedAt is read by premium overlays, so it has no caller in this repo.
const KEY = 'b4m:joined-session';
// A join older than this is no longer news to the page that opens the notebook.
const FRESH_MS = 60_000;

/** Notes that this tab just joined a shared notebook, for the page that opens it next. */
export function markSessionJoined(sessionId: string, now: number = Date.now()): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ sessionId, at: now }));
  } catch {
    // Storage can be unavailable (private mode, quota); the note is a nicety.
  }
}

/**
 * When this tab joined `sessionId`, in ms, or null if it did not just now. Reading does not clear
 * it, so a page that mounts twice or reloads on the way in still gets the same answer.
 */
export function sessionJoinedAt(sessionId: string, now: number = Date.now()): number | null {
  try {
    const noted: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    if (typeof noted !== 'object' || noted === null) return null;
    const { sessionId: id, at } = noted as { sessionId?: unknown; at?: unknown };
    return id === sessionId && typeof at === 'number' && now - at < FRESH_MS ? at : null;
  } catch {
    return null;
  }
}
