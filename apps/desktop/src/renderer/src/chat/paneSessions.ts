/**
 * Which conversations have a side pane open, remembered PER CONVERSATION like the terminal panel
 * (terminalPanelState.ts): a pane opened in one conversation must not follow the user into every
 * other one. Pane widths stay per machine. Same blocked-storage fallback as terminalPanelState.ts.
 */
export const BROWSER_PANE_SESSIONS_KEY = 'b4m.browserPane.openSessions';
export const MODEL_PANE_SESSIONS_KEY = 'b4m.modelPane.openSessions';

/** Conversations whose open pane is remembered; the oldest fall off. */
const MAX_REMEMBERED_OPEN = 100;

export function readPaneSessions(key: string): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    // Storage blocked or unreadable. Closed everywhere for this run, which is the default anyway.
    return [];
  }
}

/** Most recent first. Returns the new list so the caller's state and storage stay one value. */
export function withPaneOpen(current: readonly string[], sessionId: string, open: boolean): string[] {
  const rest = current.filter(id => id !== sessionId);
  return (open ? [sessionId, ...rest] : rest).slice(0, MAX_REMEMBERED_OPEN);
}

export function writePaneSessions(key: string, ids: readonly string[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // Kept for this run; losing it on the next launch beats throwing out of a click.
  }
}
