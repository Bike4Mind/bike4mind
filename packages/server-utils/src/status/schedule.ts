export const DUE_TOLERANCE_MS = 15_000;
export const PROBE_STALE_INTERVALS = 3;

export type TickMode = 'scheduled' | 'manual';

/** Manual runs have no scheduler timestamp, so `now` stands in. */
export function effectiveScheduledAt(mode: TickMode, scheduledTickTime: Date | null | undefined, now: Date): Date {
  return mode === 'scheduled' && scheduledTickTime ? scheduledTickTime : now;
}

/** Measured between scheduled times, so execution jitter never skips a run. */
export function isProbeDue(
  probe: { intervalSec: number },
  state: { lastRunScheduledAt: Date } | null | undefined,
  scheduledAt: Date
): boolean {
  if (!state) return true;
  return scheduledAt.getTime() - state.lastRunScheduledAt.getTime() >= probe.intervalSec * 1000 - DUE_TOLERANCE_MS;
}

export function selectDueProbes<P extends { key: string; intervalSec: number }>(
  probes: readonly P[],
  states: ReadonlyMap<string, { lastRunScheduledAt: Date }>,
  scheduledAt: Date
): P[] {
  return probes.filter(probe => isProbeDue(probe, states.get(probe.key), scheduledAt));
}
