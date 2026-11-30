import { useEffect, useState } from 'react';
import type { IChatHistoryItem } from '@bike4mind/common';

/**
 * How long a running turn may go without a save before it stops counting. The server saves a running
 * turn at least every 10s (STREAMING_HEARTBEAT_INTERVAL_MS in b4m-core/services ChatCompletionProcess),
 * so a turn silent for this long has lost its process, and must not hold the composer forever.
 */
export const OTHERS_TURN_STALE_MS = 60_000;

type Turn = Pick<IChatHistoryItem, 'status' | 'promptMeta' | 'timestamp'> & { updatedAt?: Date | string };

const savedAt = (turn: Turn): number => new Date(turn.updatedAt ?? turn.timestamp).getTime();

/**
 * In a shared notebook: the id of another person whose turn is running right now, or null. The
 * viewer's own running turn is not this; the composer already tracks it.
 */
export function othersRunningTurn(
  turns: readonly Turn[],
  viewerId: string | null | undefined,
  now: number = Date.now()
): string | null {
  if (!viewerId) return null;
  for (const turn of turns) {
    const senderId = turn.promptMeta?.session?.userId;
    if (turn.status !== 'running' || !senderId || senderId === viewerId) continue;
    if (now - savedAt(turn) <= OTHERS_TURN_STALE_MS) return senderId;
  }
  return null;
}

/** othersRunningTurn for a live list of turns; lets go of a stalled turn with no new data to re-render on. */
export function useOthersRunningTurn(turns: readonly Turn[], viewerId: string | null | undefined): string | null {
  const senderId = othersRunningTurn(turns, viewerId);
  const [, recheck] = useState(0);
  useEffect(() => {
    if (!senderId) return;
    const timer = setTimeout(() => recheck(n => n + 1), OTHERS_TURN_STALE_MS + 1_000);
    return () => clearTimeout(timer);
  }, [senderId, turns]);
  return senderId;
}
