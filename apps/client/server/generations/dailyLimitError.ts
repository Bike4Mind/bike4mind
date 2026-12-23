import { DAILY_FREE_LIMIT_REACHED_ERROR_CODE, TooManyRequestsError } from '@bike4mind/common';

/** The 429 for a generation job a free-tier daily limit refused, as checkFreeTierDailySpendCap throws it. */
export const dailyLimitError = (refusal: { message: string; retryAfterSeconds: number }) =>
  new TooManyRequestsError(refusal.message, {
    errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
    retryAfter: refusal.retryAfterSeconds,
  });
