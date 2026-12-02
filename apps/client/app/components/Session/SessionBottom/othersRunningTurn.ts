import { useEffect, useState } from 'react';
import type { IChatHistoryItem } from '@bike4mind/common';

/**
 * How long a running turn may go without a new save before it stops holding the composer. The server
 * saves a running turn at least every 10s (STREAMING_HEARTBEAT_INTERVAL_MS in b4m-core/services
 * ChatCompletionProcess), so a turn silent for this long has lost its process.
 */
export const OTHERS_TURN_STALE_MS = 60_000;

type Turn = Pick<IChatHistoryItem, 'status' | 'promptMeta' | 'timestamp'> & { updatedAt?: Date | string };

const savedAt = (turn: Turn): number => new Date(turn.updatedAt ?? turn.timestamp).getTime();

/** The most recently saved running turn another person sent, or null. */
export function othersRunningTurn(
  turns: readonly Turn[],
  viewerId: string | null | undefined
): { senderId: string; savedAt: number } | null {
  if (!viewerId) return null;
  let latest: { senderId: string; savedAt: number } | null = null;
  for (const turn of turns) {
    const senderId = turn.promptMeta?.session?.userId;
    if (turn.status !== 'running' || !senderId || senderId === viewerId) continue;
    if (!latest || savedAt(turn) > latest.savedAt) latest = { senderId, savedAt: savedAt(turn) };
  }
  return latest;
}

/**
 * In a shared notebook: the id of another person whose turn is running right now, or null. The
 * viewer's own running turn is not this; the composer already tracks it.
 *
 * A stalled turn is let go once this page has watched the same save for OTHERS_TURN_STALE_MS. The
 * wait is timed here and never compared with the save's own time, which is the server's clock.
 */
export function useOthersRunningTurn(turns: readonly Turn[], viewerId: string | null | undefined): string | null {
  const running = othersRunningTurn(turns, viewerId);
  const watched = running?.savedAt;
  const [released, setReleased] = useState<number | null>(null);
  useEffect(() => {
    if (watched === undefined) return;
    const timer = setTimeout(() => setReleased(watched), OTHERS_TURN_STALE_MS);
    return () => clearTimeout(timer);
  }, [watched]);
  return running && running.savedAt !== released ? running.senderId : null;
}
