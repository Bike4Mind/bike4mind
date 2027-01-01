import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CREDITS_PER_USD_COST } from '@bike4mind/common';

const windows = vi.hoisted(() => new Map<string, number>());

vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({
  cacheRepository: {
    tryAddWithinLimitFixedWindow: vi.fn(async (key: string, amount: number, limit: number) => {
      const count = windows.get(key) ?? 0;
      const success = count + amount <= limit;
      if (success) windows.set(key, count + amount);
      return { success, count: windows.get(key) ?? 0, expiresAt: new Date(0) };
    }),
    findByKey: vi.fn(async (key: string) => (windows.has(key) ? { result: { count: windows.get(key) } } : null)),
    releaseFromFixedWindow: vi.fn(async (key: string, amount: number) => {
      windows.set(key, Math.max(0, (windows.get(key) ?? 0) - amount));
    }),
  },
}));

import { createCheapLaneBudget, createModelTrialBudget, modelTrialBudgetHasRoom } from './cheapLaneBudget';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const DAY = '2026-12-28';
const platformKey = `cheapLane:outOfCredits:${DAY}:platform`;
const accountKey = (userId: string) => `cheapLane:outOfCredits:${DAY}:account:${userId}`;

const budget = (overrides: Partial<Parameters<typeof createCheapLaneBudget>[0]> = {}) =>
  createCheapLaneBudget({
    userId: 'u1',
    platformDailyUsd: 10,
    accountDailyCredits: CREDITS_PER_USD_COST,
    logger,
    now: () => new Date(`${DAY}T12:00:00Z`),
    ...overrides,
  });

const usage = (costUsd: number) => ({
  costUsd,
  model: 'cheap',
  inputTokens: 1,
  outputTokens: 1,
  sessionId: 's1',
  questId: 'q1',
});

const held = async (from = budget(), amounts = { preferredUsd: 0.5, minimumUsd: 0.1 }) => {
  const reserved = await from.reserve(amounts);
  if (reserved.refused) throw new Error('expected a hold');
  return reserved;
};

beforeEach(() => windows.clear());

describe('createCheapLaneBudget', () => {
  it('holds against the account and the platform, then settles both to the actual cost once', async () => {
    const hold = await held();
    expect(hold.holdUsd).toBe(0.5);
    expect([windows.get(accountKey('u1')), windows.get(platformKey)]).toEqual([500_000, 500_000]);
    await hold.settle(usage(0.02));
    await hold.release();
    expect([windows.get(accountKey('u1')), windows.get(platformKey)]).toEqual([20_000, 20_000]);
  });

  it('falls back to the smaller hold when the preferred one does not fit', async () => {
    const hold = await held(budget({ platformDailyUsd: 0.2 }));
    expect(hold.holdUsd).toBe(0.1);
    expect(windows.get(platformKey)).toBe(100_000);
  });

  it('refuses at the platform budget and leaves the account window as it was', async () => {
    await expect(
      budget({ platformDailyUsd: 0.05 }).reserve({ preferredUsd: 0.5, minimumUsd: 0.1 })
    ).resolves.toMatchObject({ refused: true, refusal: { code: 'insufficient_credits' } });
    expect(windows.get(accountKey('u1'))).toBe(0);
  });

  it('stops one account at its own ceiling without stopping another', async () => {
    await held(budget(), { preferredUsd: 1, minimumUsd: 1 });
    await expect(budget().reserve({ preferredUsd: 0.1, minimumUsd: 0.1 })).resolves.toMatchObject({ refused: true });
    await held(budget({ userId: 'u2' }));
  });

  it('releases an unspent hold and keeps the whole hold when the cost is unknown', async () => {
    await (await held()).release();
    expect(windows.get(platformKey)).toBe(0);
    await (await held()).abandon();
    expect(windows.get(platformKey)).toBe(500_000);
    await (await held(budget({ userId: 'u2' }))).settle(usage(Number.NaN));
    expect(windows.get(platformKey)).toBe(1_000_000);
  });
});

describe('createModelTrialBudget', () => {
  const now = () => new Date(`${DAY}T12:00:00Z`);
  const trial = (userId: string) => createModelTrialBudget({ userId, dailyUsd: 1, logger, now });

  it('shares one daily window across accounts, apart from the cheap lane', async () => {
    const amounts = { preferredUsd: 0.5, minimumUsd: 0.5 };
    const first = await trial('u1').reserve(amounts);
    await trial('u2').reserve(amounts);
    expect([...windows]).toEqual([[`modelTrial:${DAY}:platform`, 1_000_000]]);
    await expect(modelTrialBudgetHasRoom(1, now())).resolves.toBe(false);
    await expect(trial('u3').reserve(amounts)).resolves.toMatchObject({
      refused: true,
      refusal: { code: 'spend_cap_exceeded' },
    });

    if (first.refused) throw new Error('expected a hold');
    await first.settle(usage(0.02));
    expect(windows.get(`modelTrial:${DAY}:platform`)).toBe(520_000);
    await expect(modelTrialBudgetHasRoom(1, now())).resolves.toBe(true);
  });

  it('has no room once what is left cannot cover the smallest hold a turn takes', async () => {
    windows.set(`modelTrial:${DAY}:platform`, 520_000);
    await expect(modelTrialBudgetHasRoom(1, now(), 0.5)).resolves.toBe(false);
    await expect(modelTrialBudgetHasRoom(1, now(), 0.48)).resolves.toBe(true);
  });

  it('has room on a day nothing was spent', async () => {
    await expect(modelTrialBudgetHasRoom(1, now())).resolves.toBe(true);
  });
});
