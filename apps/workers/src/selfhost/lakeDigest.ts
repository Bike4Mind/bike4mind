import { runLakeDigestJob } from '@workers/cron/lakeDigest';
import type { SelfHostWorker } from './selfHostWorker';

export function registerLakeDigest(worker: Pick<SelfHostWorker, 'registerDailyUtcTask'>): void {
  worker.registerDailyUtcTask('lakeDigest', 13, async () => {
    await runLakeDigestJob({ emitMetrics: false });
  });
}
