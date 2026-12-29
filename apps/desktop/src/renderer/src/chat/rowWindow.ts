import { useCallback, useState } from 'react';
import type { ChatSessionSummary } from '@shared/chat';

/** A row and the gap under it at their one-line minimum (SESSION_LIST_SX), at the default text size. */
const ROW_PX = 30;
export const ROW_REM = ROW_PX / 16;
/** The fewest rows one growth adds, so slow scrolling does not grow the window row by row. */
export const ROW_WINDOW_STEP = 25;

/** Without IntersectionObserver (a test DOM) nothing could ever grow the window, so it starts whole. */
function initialLimit(): number {
  return typeof IntersectionObserver === 'undefined' ? Infinity : Math.ceil(window.innerHeight / ROW_PX);
}

export interface RowWindow {
  /** Rows to draw from the top of the list. */
  limit: number;
  growTo: (limit: number) => void;
  drawAll: () => void;
}

/**
 * How many of the sidebar's unfiled rows to draw. A row costs about a millisecond to mount, and
 * every page loaded this run stays loaded, so drawing them all made each switch to Chat slower the
 * further its list had been read. The window starts at a screenful and only grows, until `scope`
 * (the session mode) changes or the list unmounts; RowWindowSpacer stands in for the rest.
 */
export function useRowWindow(scope: string): RowWindow {
  const [held, setHeld] = useState(() => ({ scope, limit: initialLimit() }));
  // Reset while rendering, not in an effect, which would first draw the old window's rows.
  const current = held.scope === scope ? held : { scope, limit: initialLimit() };
  if (current !== held) setHeld(current);

  const growTo = useCallback((limit: number) => setHeld(now => (limit > now.limit ? { ...now, limit } : now)), []);
  const drawAll = useCallback(() => growTo(Infinity), [growTo]);
  return { limit: current.limit, growTo, drawAll };
}

export interface WindowedRows<Group> {
  /** The groups with a drawn row, each cut to its drawn sessions. */
  groups: Group[];
  drawn: number;
  /** Rows left to RowWindowSpacer. */
  hidden: number;
}

/**
 * The first `limit` rows across `groups`, in order. A session can draw several rows (its unfolded
 * sub-sessions) and its tree is never split, so a little more than `limit` may be drawn.
 */
export function windowRows<Group extends { sessions: ChatSessionSummary[] }>(
  groups: readonly Group[],
  limit: number,
  rowsOf: (session: ChatSessionSummary) => number
): WindowedRows<Group> {
  let drawn = 0;
  let hidden = 0;
  const windowed: Group[] = [];
  for (const group of groups) {
    const sessions: ChatSessionSummary[] = [];
    for (const session of group.sessions) {
      if (drawn < limit) {
        sessions.push(session);
        drawn += rowsOf(session);
      } else {
        hidden += rowsOf(session);
      }
    }
    if (sessions.length > 0) windowed.push({ ...group, sessions });
  }
  return { groups: windowed, drawn, hidden };
}
