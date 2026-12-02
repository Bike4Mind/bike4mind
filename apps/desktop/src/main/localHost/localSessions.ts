import type {
  ChatApprovalAnswer,
  ChatMessage,
  ChatSessionStatusEvent,
  ChatSessionSummary,
  ChatStreamEvent,
} from '@shared/chat';

/**
 * The stream events main's consumers act on: replies starting and ending, their usage, tools and
 * phases. Text and reasoning deltas, tool progress and background output are dropped as they
 * arrive, so main does no per-token work.
 */
export const MAIN_STREAM_EVENT_TYPES = ['start', 'usage', 'tool-start', 'tool-end', 'phase', 'done', 'error'] as const;
type MainEvent = Extract<ChatStreamEvent, { type: (typeof MAIN_STREAM_EVENT_TYPES)[number] }>;
/**
 * A `start` carries when its reply opened (ms since the epoch): the host's own stamp for a reply
 * the feed joined late and replayed, the moment it arrived for one seen live. A consumer times the
 * reply from it rather than from when it happened to see the event.
 */
export type MainStreamEvent =
  Exclude<MainEvent, { type: 'start' }> | (Extract<MainEvent, { type: 'start' }> & { startedAt: number });

/**
 * This computer's sessions as main's own consumers (the menu-bar watch, the needs-you monitor,
 * Fleet) read them: always through the local host connection (LOCAL_HOST_ID), whether that host
 * runs in this process or in the local daemon. Nothing here knows which; see LocalSessionFeed.
 *
 * `available()` is false while that connection is not up (starting, reconnecting, failed, signed
 * out of the daemon). Nothing is known about the host's sessions then, so a consumer shows no
 * counts rather than the last ones it saw, and reads everything again on `onAvailability(true)`.
 */
export type LocalSessions = {
  available(): boolean;
  /** The current scope's sessions; rejects while the host is unavailable. */
  listSessions(): Promise<ChatSessionSummary[]>;
  /** A session's summary as last listed or changed, without asking the host; null when never seen. */
  cachedSummary(sessionId: string): ChatSessionSummary | null;
  /** Every session's last status; empty while the host is unavailable. */
  sessionStatuses(): ChatSessionStatusEvent[];
  sessionMessages(sessionId: string): Promise<readonly ChatMessage[]>;
  /** Answers a parked approval through the host's request/respond, as the app window does. */
  respondToApproval(approvalId: string, answer: ChatApprovalAnswer): Promise<void>;
  onStatus(listener: (event: ChatSessionStatusEvent) => void): () => void;
  /**
   * Stream events of every session with a turn running, not only the ones a window shows, from
   * the start of that turn; idle sessions are not followed.
   */
  onStream(listener: (event: MainStreamEvent) => void): () => void;
  /**
   * A turn was followed from part-way through, so its `start` (and what came before) is missing:
   * the host could not replay it (an older host, or a turn longer than its event log holds).
   */
  onTurnJoinedLate(listener: (sessionId: string) => void): () => void;
  /** Fires on every change of `available()`; `true` comes after statuses are read again. */
  onAvailability(listener: (available: boolean) => void): () => void;
};
