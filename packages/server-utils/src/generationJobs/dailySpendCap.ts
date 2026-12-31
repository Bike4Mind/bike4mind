import { usageEventRepository, userRepository } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import type { DailySpendCapDeps } from '@bike4mind/services/generationJobs';
import { checkFreeTierDailySpendCap } from '../billing/freeTierDailyCapGate';
import {
  checkFreeTierFeatureDailyLimit,
  dailyCapRefusal,
  type CreditLimitedFeature,
} from '../billing/freeTierFeatureDailyLimit';

const logger = new Logger({ metadata: { component: 'generationJobs' } });

type CheckDailySpendCap = NonNullable<DailySpendCapDeps['checkDailySpendCap']>;

const checkOverallCap = ({ userId, billingOrganizationId }: Parameters<CheckDailySpendCap>[0]) =>
  checkFreeTierDailySpendCap({ userId, userRepository, billingOrganizationId, usageEventRepository, logger });

/** The overall free-tier daily cap as a value, for a credit-charging job kind that has no feature limit (renders). */
export const checkDailySpendCap: CheckDailySpendCap = payer => dailyCapRefusal(() => checkOverallCap(payer));

/** The overall free-tier daily cap, then the feature's own limit; the first one reached is the refusal. */
export const dailySpendCapFor =
  (feature: CreditLimitedFeature): CheckDailySpendCap =>
  payer =>
    dailyCapRefusal(async () => {
      await checkOverallCap(payer);
      await checkFreeTierFeatureDailyLimit({
        user: payer.userId,
        feature,
        billingOrganizationId: payer.billingOrganizationId,
        logger,
      });
    });
