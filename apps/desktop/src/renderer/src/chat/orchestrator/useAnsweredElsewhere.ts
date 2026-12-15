import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PendingDecision } from '@shared/pendingDecisions';
import { decisionKey } from './scene/dialogue';

/** How long a card answered somewhere else stays up, saying so, before it goes (ms). */
export const ANSWERED_ELSEWHERE_MS = 4000;

export type ShownDecision = { decision: PendingDecision; answeredElsewhere: boolean };

export interface AnsweredElsewhere {
  /** The open decisions, plus each one recently answered elsewhere, flagged; in input order, ghosts last. */
  shown: ShownDecision[];
  /** The user acted on this card here, so its going is their own answer and closes it at once. */
  markActed(decision: PendingDecision): void;
  /** Main found it already settled when the user acted (a stale card): say so as for an answer elsewhere. */
  markStale(decision: PendingDecision): void;
}

/**
 * Keeps a decision that leaves `decisions` without the user acting on it in this window up for
 * ANSWERED_ELSEWHERE_MS, flagged, so a card does not vanish under the cursor. A decision whose session is
 * `unsettled` (not read yet, or its read failed) is held back until it settles; one whose session left
 * `present` (archived, say) just goes. A flagged decision that comes back is open again and drops its flag.
 */
export function useAnsweredElsewhere(
  decisions: readonly PendingDecision[],
  unsettled: ReadonlySet<string>,
  present: ReadonlySet<string>
): AnsweredElsewhere {
  const [ghosts, setGhosts] = useState<ReadonlyMap<string, PendingDecision>>(() => new Map());
  const acted = useRef(new Set<string>());
  const known = useRef(new Map<string, PendingDecision>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const addGhost = useCallback((decision: PendingDecision) => {
    const key = decisionKey(decision);
    clearTimeout(timers.current.get(key));
    timers.current.set(
      key,
      setTimeout(() => {
        timers.current.delete(key);
        setGhosts(current => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
      }, ANSWERED_ELSEWHERE_MS)
    );
    setGhosts(current => new Map(current).set(key, decision));
  }, []);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  // Layout, not passive: the vanished card turns into its ghost before the browser paints the gap.
  useLayoutEffect(() => {
    const current = new Map(decisions.map(decision => [decisionKey(decision), decision]));
    for (const key of current.keys()) {
      const timer = timers.current.get(key);
      if (known.current.has(key) || timer === undefined) continue;
      clearTimeout(timer);
      timers.current.delete(key);
      setGhosts(shown => {
        const next = new Map(shown);
        next.delete(key);
        return next;
      });
    }
    const next = new Map(current);
    for (const [key, decision] of known.current) {
      if (current.has(key)) continue;
      if (unsettled.has(decision.sessionId)) next.set(key, decision);
      else if (acted.current.delete(key)) continue;
      else if (present.has(decision.sessionId)) addGhost(decision);
    }
    known.current = next;
  }, [decisions, unsettled, present, addGhost]);

  const markActed = useCallback((decision: PendingDecision) => {
    acted.current.add(decisionKey(decision));
  }, []);
  const markStale = useCallback(
    (decision: PendingDecision) => {
      acted.current.delete(decisionKey(decision));
      addGhost(decision);
    },
    [addGhost]
  );

  const openKeys = new Set(decisions.map(decisionKey));
  const shown: ShownDecision[] = [
    ...decisions.map(decision => ({ decision, answeredElsewhere: ghosts.has(decisionKey(decision)) })),
    ...[...ghosts].filter(([key]) => !openKeys.has(key)).map(([, decision]) => ({ decision, answeredElsewhere: true })),
  ];
  return { shown, markActed, markStale };
}
