import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  TooManyRequestsError,
  type GenerationJobCreateInput,
} from '@bike4mind/common';
import { generationJobRepository } from '@bike4mind/database';

const { checkFreeTierDailySpendCap, checkFreeTierFeatureDailyLimit } = vi.hoisted(() => ({
  checkFreeTierDailySpendCap: vi.fn(),
  checkFreeTierFeatureDailyLimit: vi.fn(),
}));
vi.mock('../billing/freeTierDailyCapGate', async importOriginal => ({
  ...(await importOriginal<typeof import('../billing/freeTierDailyCapGate')>()),
  checkFreeTierDailySpendCap,
}));
vi.mock('../billing/freeTierFeatureDailyLimit', async importOriginal => ({
  ...(await importOriginal<typeof import('../billing/freeTierFeatureDailyLimit')>()),
  checkFreeTierFeatureDailyLimit,
}));
// Both read SST resources at import; no dep under test uses them.
vi.mock('../utils/config', () => ({ Config: {} }));
vi.mock('sst', () => ({ Resource: {} }));

import { getCreateSoundEffectJobDeps, getCreateSpeechJobDeps } from './audioJobWiring';
import { checkDailySpendCap, dailySpendCapFor } from './dailySpendCap';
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

  it('is wired into render job creation, which has no feature limit', () => {
    expect(getCreateRenderJobsDeps().checkDailySpendCap).toBe(checkDailySpendCap);
  });
});

describe('dailySpendCapFor', () => {
  const payer = { userId: 'u1', billingOrganizationId: null };
  const refusal = (message: string) =>
    new TooManyRequestsError(message, { errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE, retryAfter: 60 });

  beforeEach(() => {
    checkFreeTierDailySpendCap.mockReset().mockResolvedValue(undefined);
    checkFreeTierFeatureDailyLimit.mockReset().mockResolvedValue(undefined);
  });

  it('refuses with the overall cap first when both limits are reached', async () => {
    checkFreeTierDailySpendCap.mockRejectedValue(refusal('overall'));
    checkFreeTierFeatureDailyLimit.mockRejectedValue(refusal('feature'));
    expect(await dailySpendCapFor('music')(payer)).toEqual({ message: 'overall', retryAfterSeconds: 60 });
    expect(checkFreeTierFeatureDailyLimit).not.toHaveBeenCalled();
  });

  it('refuses with the feature limit when the overall cap has room', async () => {
    checkFreeTierFeatureDailyLimit.mockRejectedValue(refusal('feature'));
    expect(await dailySpendCapFor('music')(payer)).toEqual({ message: 'feature', retryAfterSeconds: 60 });
  });

  it.each([
    ['tts', getCreateSpeechJobDeps],
    ['soundEffects', getCreateSoundEffectJobDeps],
  ])('applies the %s quota with client attribution enabled', async (feature, getDeps) => {
    const deps = getDeps(undefined, { client: 'desktop' });
    await expect(deps.checkDailySpendCap?.(payer)).resolves.toBeUndefined();
    expect(checkFreeTierFeatureDailyLimit).toHaveBeenCalledWith(expect.objectContaining({ user: 'u1', feature }));

    // Only the origin fields are under test here. The repository stub stops the insert.
    const stopped = new Error('stop before database insert');
    const createJob = vi.spyOn(generationJobRepository, 'createJob').mockRejectedValueOnce(stopped);
    try {
      await expect(deps.repository.createJob({ requestedBy: payer.userId } as GenerationJobCreateInput)).rejects.toBe(
        stopped
      );
      expect(createJob).toHaveBeenCalledExactlyOnceWith({ requestedBy: payer.userId, client: 'desktop' });
    } finally {
      createJob.mockRestore();
    }
  });

  it.each([
    ['image', getCreateImageJobsDeps],
    ['video', getCreateVideoJobDeps],
    ['music', getCreateMusicJobDeps],
    ['tts', getCreateSpeechJobDeps],
    ['soundEffects', getCreateSoundEffectJobDeps],
  ])('checks the overall cap and the %s limit at job creation', async (feature, getDeps) => {
    expect(await getDeps().checkDailySpendCap?.(payer)).toBeUndefined();
    expect(checkFreeTierDailySpendCap).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }));
    expect(checkFreeTierFeatureDailyLimit).toHaveBeenCalledWith(expect.objectContaining({ user: 'u1', feature }));
  });
});
