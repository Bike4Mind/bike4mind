import { useSyncExternalStore } from 'react';
import { deriveTaskAgentState, type AgentState } from '@shared/agentState';
import type { ChatSessionStatus, ChatSessionSummary } from '@shared/chat';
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

/** Agent View's rule: a review child in one of REVIEW_ACTIVE_STATES owes no verdict yet. */
export function reviewStatusForAgent(record: ReviewRecord | undefined, state: AgentState): ReviewStatus | undefined {
  return record && deriveReviewStatus(record, REVIEW_ACTIVE_STATES.has(state));
}

/** The sidebar's form: the row's agent state, derived as the roster derives it, under the same rule. */
export function reviewStatusForSession(
  record: ReviewRecord | undefined,
  session: Pick<ChatSessionSummary, 'workerTask' | 'lastOutcome'>,
  status: ChatSessionStatus | undefined
): ReviewStatus | undefined {
  return record && reviewStatusForAgent(record, deriveTaskAgentState(session, status));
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
