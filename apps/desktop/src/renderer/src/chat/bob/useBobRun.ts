import { useCallback, useEffect, useRef, useState } from 'react';
import type { BobApi, BobPollStopReason, BobRun } from '@shared/bob';

export interface BobRunStop {
  reason: BobPollStopReason;
  error?: string;
}

export interface BobRunState {
  run: BobRun | null;
  /** Why the run could not be opened at all. */
  error: string | null;
  /** Main stopped following a run that has not settled (timeout, sign-out, failures). */
  stopped: BobRunStop | null;
  /** Read the run again and resume following it. */
  retry: () => void;
}

interface Held {
  runId: string;
  run?: BobRun;
  error?: string;
  stopped?: BobRunStop;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Follows one run while mounted: reads it once, asks main to poll it while it reads, and applies
 * each pushed change. Unmounting unwatches, so leaving the place never leaves a poller behind;
 * mounting again reads and watches afresh.
 */
export function useBobRun(api: BobApi, runId: string): BobRunState {
  const latest = useRef(api);
  latest.current = api;
  const [held, setHeld] = useState<Held>({ runId });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const bob = latest.current;
    let live = true;
    setHeld({ runId });
    const unsubscribe = bob.onRunChanged(event => {
      // 'unwatched' is this hook's own cleanup echoing back.
      if (!live || event.runId !== runId || event.stopped?.reason === 'unwatched') return;
      setHeld(current => ({
        runId,
        run: event.run ?? current.run,
        stopped: event.stopped && event.stopped.reason !== 'settled' ? event.stopped : undefined,
      }));
    });
    const fail = (error: string) => live && setHeld(current => (current.run ? current : { runId, error }));
    const stop = (error: string) => live && setHeld(current => ({ ...current, stopped: { reason: 'failed', error } }));
    bob.read(runId).then(
      result => {
        if (!live) return;
        if (!result.ok) return fail(result.error);
        // A pushed change that landed first is newer than this read.
        setHeld(current => (current.run ? current : { runId, run: result.run }));
        if (result.run.status !== 'reading') return;
        bob.watch(runId).then(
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
      void bob.unwatch(runId);
    };
  }, [runId, attempt]);

  const retry = useCallback(() => setAttempt(current => current + 1), []);
  const current = held.runId === runId ? held : { runId };
  return { run: current.run ?? null, error: current.error ?? null, stopped: current.stopped ?? null, retry };
}
