import { runStatusTickCron } from '@workers/cron/statusTick';
import type { SelfHostWorker } from './selfHostWorker';

/** Matches the hosted rate(1 minute) schedule in infra/statusPage.ts. */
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
