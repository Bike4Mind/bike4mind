import { AxiosError } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n from 'i18next';
import { describeDailyLimit, describeGenerationError, GENERATION_RATE_LIMITED_MESSAGE } from './generationErrors';

const axiosError = (status: number, data: unknown) =>
  Object.assign(new AxiosError('Request failed'), { response: { status, data } });
const dailyCap = axiosError(429, { error: 'server text', errorCode: 'daily_free_limit_reached' });

describe('the free-tier daily limit message', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('replaces the wait-a-moment text for a daily cap only', () => {
    vi.spyOn(i18n, 't').mockReturnValue('daily limit text');
    expect(describeGenerationError([], {}, dailyCap, 'fallback')).toBe('daily limit text');
    expect(i18n.t).toHaveBeenCalledWith('session.errors.dailyFreeLimitReached');
    expect(describeGenerationError([], {}, axiosError(429, {}), 'fallback')).toBe(GENERATION_RATE_LIMITED_MESSAGE);
  });

  it('is absent for any other error', () => {
    expect(describeDailyLimit(axiosError(429, { errorCode: 'other' }))).toBeUndefined();
    expect(describeDailyLimit(new Error('offline'))).toBeUndefined();
  });
});
