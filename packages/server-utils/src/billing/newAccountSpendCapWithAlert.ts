import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import { newAccountSpendCapAdapters } from '@bike4mind/database/models/billing/newAccountSpendCapAdapters';
import type { creditService } from '@bike4mind/services';
import { recordUserLimitEvent } from './userLimitEvents';

/**
 * The deployed spend-cap adapters plus a LiveOps alert on each refusal. Every hold path in the apps
 * passes these rather than the bare database adapters. They delegate on use rather than spreading at
 * import, so a module that only imports a hold path does not read the database adapters.
 */
export const newAccountSpendCapAdaptersWithAlert: creditService.NewAccountSpendCapAdapters = {
  get adminSettings() {
    return newAccountSpendCapAdapters.adminSettings;
  },
  personalSpendSince: (userId, since, options) =>
    options
      ? newAccountSpendCapAdapters.personalSpendSince(userId, since, options)
      : newAccountSpendCapAdapters.personalSpendSince(userId, since),
  get interventionSpendWindow() {
    return cacheRepository;
  },
  // Loaded on first refusal: the Slack module reads deploy config at import, and every hold path
  // (and every suite that imports one) would otherwise pull it in.
  onRefused: async ({ userId, refusal, requestedCredits, cheapLane }) => {
    if (cheapLane) {
      const { emitCheapLaneMetric } = await import('./cheapLaneMetric');
      void emitCheapLaneMetric('refused', 'dailyCredits');
    }
    await recordUserLimitEvent({
      userId,
      kind: refusal.window === 'hour' ? 'new_account_hourly_cap' : 'new_account_daily_cap',
      details: {
        capCredits: refusal.capCredits,
        spentCredits: Math.ceil(refusal.spentCredits),
        requestedCredits: Math.ceil(requestedCredits),
        ...(cheapLane ? { cheapLane } : {}),
      },
    });
    const { alertFraudBlock } = await import('./fraudBlockAlert');
    await alertFraudBlock({
      kind: 'newAccountSpendCap',
      userId,
      details: [
        `*Cap:* ${refusal.capCredits.toLocaleString('en-US')} credits per ${refusal.window}${cheapLane ? ' (cheap lane)' : ''}, ` +
          `${Math.ceil(refusal.spentCredits).toLocaleString('en-US')} spent, ` +
          `${Math.ceil(requestedCredits).toLocaleString('en-US')} requested`,
      ],
    });
  },
};
