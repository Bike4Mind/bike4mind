import { useCallback, useMemo } from 'react';
import type { PendingDecision } from '@shared/pendingDecisions';
import { useAnsweredElsewhere, type AnsweredElsewhere, type ShownDecision } from '../orchestrator/useAnsweredElsewhere';
import { usePendingDecisions, type DecisionSession, type PendingDecisions } from '../orchestrator/usePendingDecisions';
import type { BoardEntry, BoardGroup } from './agentsBoard';

const NO_ENTRIES: readonly BoardEntry[] = [];
const NONE_SHOWN: readonly ShownDecision[] = [];

export interface BoardDecisions
  extends Pick<AnsweredElsewhere, 'markActed' | 'markStale'>, Pick<PendingDecisions, 'errors' | 'refresh'> {
  /** The requests to draw for one session, the ones just answered elsewhere included. */
  shownFor(sessionId: string): readonly ShownDecision[];
}

/** A waiting row is about what blocks the session; rerunning its last turn belongs in the conversation. */
const isRequest = (decision: PendingDecision) => decision.kind !== 'error' && decision.kind !== 'stopped';

/** What the board's waiting sessions ask. Transcripts are read for those alone, while the board is mounted. */
export function useBoardDecisions(groups: readonly BoardGroup[]): BoardDecisions {
  const waiting = groups.find(group => group.key === 'waiting')?.entries ?? NO_ENTRIES;
  const sessions = useMemo(
    () =>
      waiting.map((entry): DecisionSession => ({
        id: entry.id,
        workerTask: entry.workerTask,
        waiting: true,
        refreshKey: entry.updatedAt,
      })),
    [waiting]
  );
  const { byId, errors, unsettled, refresh } = usePendingDecisions(sessions, { keepWhileReading: true });
  const decisions = useMemo(() => [...byId.values()].flat().filter(isRequest), [byId]);
  const present = useMemo(() => new Set(waiting.map(entry => entry.id)), [waiting]);
  const { shown, markActed, markStale } = useAnsweredElsewhere(decisions, unsettled, present);

  const bySession = new Map<string, ShownDecision[]>();
  for (const item of shown) {
    const { sessionId } = item.decision;
    const items = bySession.get(sessionId);
    if (items) items.push(item);
    else bySession.set(sessionId, [item]);
  }
  const shownFor = (sessionId: string) => bySession.get(sessionId) ?? NONE_SHOWN;
  const refreshOne = useCallback((sessionId?: string) => refresh(sessionId), [refresh]);
  return { shownFor, errors, refresh: refreshOne, markActed, markStale };
}
