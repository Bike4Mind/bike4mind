import type { AutoContainmentRunResult } from './executor';

/**
 * Counts one run's containment results: `skipped:<reason>` or `decided:<outcome>`, so a sweep that
 * decided nothing still says why in its summary log.
 */
export class ContainmentTally {
  readonly counts: Record<string, number> = {};

  add(run: AutoContainmentRunResult): void {
    const key = run.status === 'skipped' ? `skipped:${run.reason}` : `decided:${run.decision.outcome}`;
    this.counts[key] = (this.counts[key] ?? 0) + 1;
  }
}
