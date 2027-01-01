import { Logger } from '@bike4mind/observability';
import { Config } from '@bike4mind/server-utils/utils/config';
import { runPaymentReviewSync } from '@workers/cron/paymentReviewSync';
import type { SelfHostWorker } from './selfHostWorker';

/** Matches the hosted paymentReviewSync cron's rate(1 hour) in infra/cron.ts; keep them in step. */
export const PAYMENT_REVIEW_SYNC_INTERVAL_MS = 60 * 60_000;

/** No-op when Stripe is unconfigured. */
export function registerPaymentReviewSync(worker: Pick<SelfHostWorker, 'registerScheduledTask'>): void {
  worker.registerScheduledTask(
    'paymentReviewSync',
    PAYMENT_REVIEW_SYNC_INTERVAL_MS,
    async () => {
      await runPaymentReviewSync(new Logger({ metadata: { service: 'paymentReviewSync', stage: Config.STAGE } }));
    },
    // Each review is stored and reminded about once, so a boot run only does the next tick's work sooner.
    { runOnStartup: true }
  );
}
