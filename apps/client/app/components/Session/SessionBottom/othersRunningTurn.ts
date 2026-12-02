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
  return findOthersRunningTurn(turns, viewerId, now)?.senderId ?? null;
}

function findOthersRunningTurn(
  turns: readonly Turn[],
  viewerId: string | null | undefined,
  now: number
): { senderId: string; savedAt: number } | null {
  if (!viewerId) return null;
  for (const turn of turns) {
    const senderId = turn.promptMeta?.session?.userId;
    if (turn.status !== 'running' || !senderId || senderId === viewerId) continue;
    if (now - savedAt(turn) <= OTHERS_TURN_STALE_MS) return { senderId, savedAt: savedAt(turn) };
  }
  return null;
}

/** othersRunningTurn for a live list of turns; lets go of a stalled turn with no new data to re-render on. */
export function useOthersRunningTurn(turns: readonly Turn[], viewerId: string | null | undefined): string | null {
  // The clock is state the timer below advances, not read during render.
  const [now, setNow] = useState(() => Date.now());
  const running = findOthersRunningTurn(turns, viewerId, now);
  const senderId = running?.senderId ?? null;
  const turnSavedAt = running?.savedAt;
  useEffect(() => {
    if (turnSavedAt === undefined) return;
    const wait = Math.max(0, turnSavedAt + OTHERS_TURN_STALE_MS - Date.now()) + 1_000;
    const timer = setTimeout(() => setNow(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [turnSavedAt]);
  return senderId;
}
