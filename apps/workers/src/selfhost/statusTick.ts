import { runStatusTickCron } from '@workers/cron/statusTick';
import type { SelfHostWorker } from './selfHostWorker';

/** The hosted schedule (not wired in infra/cron.ts yet) should use the same rate(1 minute). */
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
