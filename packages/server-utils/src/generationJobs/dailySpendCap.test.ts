import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DAILY_FREE_LIMIT_REACHED_ERROR_CODE, TooManyRequestsError } from '@bike4mind/common';

const { checkFreeTierDailySpendCap } = vi.hoisted(() => ({ checkFreeTierDailySpendCap: vi.fn() }));
vi.mock('../billing/freeTierDailyCapGate', async importOriginal => ({
  ...(await importOriginal<typeof import('../billing/freeTierDailyCapGate')>()),
  checkFreeTierDailySpendCap,
}));
// Both read SST resources at import; no dep under test uses them.
vi.mock('../utils/config', () => ({ Config: {} }));
vi.mock('sst', () => ({ Resource: {} }));

import { getCreateSoundEffectJobDeps, getCreateSpeechJobDeps } from './audioJobWiring';
import { checkDailySpendCap } from './dailySpendCap';
import {
  getCreateImageJobsDeps,
  getCreateMusicJobDeps,
  getCreateRenderJobsDeps,
  getCreateVideoJobDeps,
} from './wiring';

describe('checkDailySpendCap', () => {
  beforeEach(() => {
    checkFreeTierDailySpendCap.mockReset();
  });

  it('passes the user and the payer to the gate, and returns nothing when it passes', async () => {
    checkFreeTierDailySpendCap.mockResolvedValue(undefined);
    expect(await checkDailySpendCap({ userId: 'u1', billingOrganizationId: 'org1' })).toBeUndefined();
    expect(checkFreeTierDailySpendCap).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', billingOrganizationId: 'org1' })
    );
  });

  it('returns the cap refusal as a value', async () => {
    checkFreeTierDailySpendCap.mockRejectedValue(
      new TooManyRequestsError('limit', { errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE, retryAfter: 60 })
    );
    expect(await checkDailySpendCap({ userId: 'u1', billingOrganizationId: null })).toEqual({
      message: 'limit',
      retryAfterSeconds: 60,
    });
  });

  it('keeps the daily-allowance headers of the refusal', async () => {
    const rateLimitHeaders = { 'X-Daily-Credits-Remaining': '0' };
    checkFreeTierDailySpendCap.mockRejectedValue(
      new TooManyRequestsError('limit', {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
        retryAfter: 60,
        rateLimitHeaders,
      })
    );
    expect(await checkDailySpendCap({ userId: 'u1', billingOrganizationId: null })).toMatchObject({ rateLimitHeaders });
  });

  it('rethrows any other error', async () => {
    const failure = new Error('boom');
    checkFreeTierDailySpendCap.mockRejectedValue(failure);
    await expect(checkDailySpendCap({ userId: 'u1', billingOrganizationId: null })).rejects.toBe(failure);
  });

  it.each([
    ['image', getCreateImageJobsDeps],
    ['video', getCreateVideoJobDeps],
    ['music', getCreateMusicJobDeps],
    ['render', getCreateRenderJobsDeps],
    ['speech', getCreateSpeechJobDeps],
    ['sound effect', getCreateSoundEffectJobDeps],
  ])('is wired into %s job creation', (_kind, getDeps) => {
    expect(getDeps().checkDailySpendCap).toBe(checkDailySpendCap);
  });
});
