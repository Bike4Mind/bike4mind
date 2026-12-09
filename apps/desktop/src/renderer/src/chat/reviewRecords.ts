import { useSyncExternalStore } from 'react';
import { deriveTaskAgentState, type AgentState } from '@shared/agentState';
import type { ChatSessionStatus, ChatSessionSummary } from '@shared/chat';
import { pendingDecisionOf } from '@shared/orchestration';
import {
  REVIEW_ACTIVE_STATES,
  deriveReviewStatus,
  sameReviewRecord,
  type ReviewRecord,
  type ReviewRecordEvent,
  type ReviewStatus,
} from '@shared/reviewStatus';

export type ReviewRecords = ReadonlyMap<string, ReviewRecord>;

/** Fold main's pushes into the map; returns `current` itself when nothing changed. */
export function applyReviewEvents(current: ReviewRecords, events: readonly ReviewRecordEvent[]): ReviewRecords {
  let next: Map<string, ReviewRecord> | null = null;
  for (const event of events) {
    if (sameReviewRecord((next ?? current).get(event.sessionId), event.record)) continue;
    next ??= new Map(current);
    if (event.record) next.set(event.sessionId, event.record);
    else next.delete(event.sessionId);
  }
  return next ?? current;
}

/**
 * Whether a review child is still going, so no verdict is owed yet: the one rule for Agent View and the
 * sidebar. A child in REVIEW_ACTIVE_STATES is going, except one that reads `needs-you` only because its
 * finished reply is unread: its turn is over. A real decision (an approval, a question, a task decision)
 * keeps it going.
 */
export function isReviewChildActive(state: AgentState, unreadReply: boolean, deciding: boolean): boolean {
  if (!REVIEW_ACTIVE_STATES.has(state)) return false;
  return !(state === 'needs-you' && unreadReply && !deciding);
}

/** Agent View's form; `unreadReply` and `deciding` as isReviewChildActive takes them. */
export function reviewStatusForAgent(
  record: ReviewRecord | undefined,
  state: AgentState,
  unreadReply = false,
  deciding = false
): ReviewStatus | undefined {
  return record && deriveReviewStatus(record, isReviewChildActive(state, unreadReply, deciding));
}

/** The sidebar's form: the row's agent state, derived as the roster derives it, under the same rule. */
export function reviewStatusForSession(
  record: ReviewRecord | undefined,
  session: Pick<ChatSessionSummary, 'id' | 'workerTask' | 'lastOutcome'>,
  status: ChatSessionStatus | undefined,
  unreadReplies?: ReadonlySet<string>
): ReviewStatus | undefined {
  return (
    record &&
    reviewStatusForAgent(
      record,
      deriveTaskAgentState(session, status),
      unreadReplies?.has(session.id) ?? false,
      pendingDecisionOf(session.workerTask) !== undefined
    )
  );
}

// One subscription for the whole window, made on first use and kept for its lifetime: every view
// (scene, quest board, sidebar) reads the same map.
let records: ReviewRecords = new Map();
const listeners = new Set<() => void>();
let connected = false;

function update(next: ReviewRecords): void {
  if (next === records) return;
  records = next;
  for (const listener of listeners) listener();
}

/** Subscribed before the snapshot is read, which then fills only sessions no push has covered. */
function connect(): void {
  const api = typeof window === 'undefined' ? undefined : window.b4m?.pullRequests;
  if (connected || !api?.getReviews || !api.onReviewChanged) return;
  connected = true;
  const pushed = new Set<string>();
  api.onReviewChanged(event => {
    pushed.add(event.sessionId);
    update(applyReviewEvents(records, [event]));
  });
  void api
    .getReviews()
    .then(snapshot =>
      update(
        applyReviewEvents(
          records,
          snapshot.filter(event => !pushed.has(event.sessionId))
        )
      )
    )
    .catch(() => undefined);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  connect();
  return () => listeners.delete(listener);
}

const snapshot = () => records;

/** Every review sub-session's record, kept current by main's pushes. Nothing here reads GitHub. */
export function useReviewRecords(): ReviewRecords {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
