import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { mergeStatusSources, type MergedStatus } from '@bike4mind/common/status';
import { sharedStatusStore, type StatusDataSource, type StatusStoreState } from './dataSource';

export const RECOMPUTE_MS = 15_000;

export interface StatusData {
  settled: boolean;
  state: StatusStoreState;
  merged: MergedStatus;
  /** Server time as of this render. */
  now: number;
}

/** The merged status, recomputed as time passes so a summary that stops updating turns stale on screen. */
export function useStatusData(source: StatusDataSource): StatusData {
  const { store, retain } = useMemo(() => sharedStatusStore(source), [source]);
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const release = retain();
    const timer = setInterval(() => setTick(value => value + 1), RECOMPUTE_MS);
    return () => {
      clearInterval(timer);
      release();
    };
  }, [retain]);

  const now = useMemo(() => store.serverNow(), [store, state, tick]);
  const merged = useMemo(
    () =>
      mergeStatusSources(state.summary, state.breakglass, state.external, now, {
        incidentsIndex: state.incidentsIndex,
      }),
    [state, now]
  );
  return { settled: state.settled, state, merged, now };
}
