import { DAILY_FREE_LIMIT_REACHED_ERROR_CODE, TooManyRequestsError } from '@bike4mind/common';

/** The free-tier daily cap refusal of a create function, as the 429 every capped route answers. */
export const dailyLimitError = (refusal: { message: string; retryAfterSeconds: number }) =>
  new TooManyRequestsError(refusal.message, {
    errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
    retryAfter: refusal.retryAfterSeconds,
  });
