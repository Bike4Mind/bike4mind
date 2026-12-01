import { runStatusTickCron } from '@workers/cron/statusTick';
import type { SelfHostWorker } from './selfHostWorker';

/** Matches the hosted statusTick cron's rate(1 minute) in infra/cron.ts; keep them in step. */
export const STATUS_TICK_INTERVAL_MS = 60_000;

export function registerStatusTick(worker: Pick<SelfHostWorker, 'registerScheduledTask'>): void {
  worker.registerScheduledTask(
    'statusTick',
    STATUS_TICK_INTERVAL_MS,
    async () => {
      await runStatusTickCron({ emitMetrics: false });
    },
    { runOnStartup: true }
  );
}
