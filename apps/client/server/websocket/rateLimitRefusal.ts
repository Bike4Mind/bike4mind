import type { TooManyRequestsError } from '@bike4mind/common';

/** The parts of a rate-limit refusal a WebSocket frame carries beside its message. `retryAfter` is in seconds. */
export type RateLimitRefusalFields = { errorCode?: string; upgradeUrl?: string; retryAfter?: number };

/** Picks the client-facing fields; the rest of `additionalInfo` is for HTTP headers. Absent fields are omitted. */
export function rateLimitRefusalFields({ additionalInfo }: TooManyRequestsError): RateLimitRefusalFields {
  const { errorCode, upgradeUrl, retryAfter } = additionalInfo ?? {};
  return {
    ...(typeof errorCode === 'string' && { errorCode }),
    ...(typeof upgradeUrl === 'string' && { upgradeUrl }),
    ...(typeof retryAfter === 'number' && { retryAfter }),
  };
}
