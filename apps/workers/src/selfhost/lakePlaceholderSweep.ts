import { runLakePlaceholderSweep } from '@workers/cron/lakePlaceholderSweep';
import type { SelfHostWorker } from './selfHostWorker';

/** Matches the hosted lakePlaceholderSweep cron's rate(1 day) in infra/cron.ts. */
export const LAKE_PLACEHOLDER_SWEEP_INTERVAL_MS = 24 * 60 * 60_000;

export function registerLakePlaceholderSweep(worker: SelfHostWorker): void {
  worker.registerScheduledTask('lakePlaceholderSweep', LAKE_PLACEHOLDER_SWEEP_INTERVAL_MS, async () => {
    await runLakePlaceholderSweep();
  });
}
