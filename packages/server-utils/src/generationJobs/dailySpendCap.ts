import { usageEventRepository, userRepository } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import type { DailySpendCapDeps } from '@bike4mind/services/generationJobs';
import { checkFreeTierDailySpendCap, isFreeTierDailyCapError } from '../billing/freeTierDailyCapGate';
import type { RateLimitErrorInfo } from '../cli/auth';

const logger = new Logger({ metadata: { component: 'generationJobs' } });

/** The free-tier daily cap as a value, for the create functions of every credit-charging job kind. */
export const checkDailySpendCap: NonNullable<DailySpendCapDeps['checkDailySpendCap']> = async ({
  userId,
  billingOrganizationId,
}) => {
  try {
    await checkFreeTierDailySpendCap({
      userId,
      userRepository,
      billingOrganizationId,
      usageEventRepository,
      logger,
    });
    return undefined;
  } catch (error) {
    if (!isFreeTierDailyCapError(error)) throw error;
    const { retryAfter, rateLimitHeaders }: RateLimitErrorInfo = error.additionalInfo ?? {};
    return {
      message: error.message,
      retryAfterSeconds: Number(retryAfter ?? 0),
      ...(rateLimitHeaders && { rateLimitHeaders }),
    };
  }
};
