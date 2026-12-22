import { useCallback, useEffect, useRef, useState } from 'react';
import { bobComparisonAwaitsWriteUp, type BobApi, type BobComparison } from '@shared/bob';
import type { BobRunStop } from './useBobRun';

export interface BobComparisonState {
  comparison: BobComparison | null;
  error: string | null;
  stopped: BobRunStop | null;
  /** Main stopped following because both sides and the write-up settled. */
  settled: boolean;
  retry: () => void;
}

interface Held {
  comparisonId: string;
  comparison?: BobComparison;
  error?: string;
  stopped?: BobRunStop;
  settled?: boolean;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Follows one comparison while mounted, as useBobRun follows a run: reads it once, asks main to poll
 * it while a side reads or the write-up is pending, and unwatches on unmount.
 */
export function useBobComparison(api: BobApi, comparisonId: string): BobComparisonState {
  const latest = useRef(api);
  latest.current = api;
  const [held, setHeld] = useState<Held>({ comparisonId });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const bob = latest.current;
    let live = true;
    setHeld({ comparisonId });
    const unsubscribe = bob.onComparisonChanged(event => {
      if (!live || event.comparisonId !== comparisonId || event.stopped?.reason === 'unwatched') return;
      setHeld(current => ({
        comparisonId,
        comparison: event.comparison ?? current.comparison,
        stopped: event.stopped && event.stopped.reason !== 'settled' ? event.stopped : undefined,
        settled: event.stopped?.reason === 'settled',
      }));
    });
    const fail = (error: string) =>
      live && setHeld(current => (current.comparison ? current : { comparisonId, error }));
    const stop = (error: string) => live && setHeld(current => ({ ...current, stopped: { reason: 'failed', error } }));
    bob.compareRead(comparisonId).then(
      result => {
        if (!live) return;
        if (!result.ok) return fail(result.error);
        const following = result.comparison.status === 'reading' || bobComparisonAwaitsWriteUp(result.comparison);
        setHeld(current =>
          current.comparison ? current : { comparisonId, comparison: result.comparison, settled: !following }
        );
        if (!following) return;
        bob.compareWatch(comparisonId).then(
          watched => {
            if (!watched.ok) stop(watched.error);
          },
          (error: unknown) => stop(messageOf(error))
        );
      },
      (error: unknown) => fail(messageOf(error))
    );
    return () => {
      live = false;
      unsubscribe();
      void bob.compareUnwatch(comparisonId);
    };
  }, [comparisonId, attempt]);

  const retry = useCallback(() => setAttempt(current => current + 1), []);
  const current = held.comparisonId === comparisonId ? held : { comparisonId };
  return {
    comparison: current.comparison ?? null,
    error: current.error ?? null,
    stopped: current.stopped ?? null,
    settled: current.settled ?? false,
    retry,
  };
}
