import { describe, expect, it, vi } from 'vitest';
import { CREDITS_PER_USD_COST } from '@bike4mind/common';
import { claimEmptyTurnWaiver, unchargedTurnAllowances } from './emptyTurnWaiver';

const NOW = new Date('2026-12-28T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const established = { id: 'user1', createdAt: new Date(NOW.getTime() - 60 * DAY_MS) };
const logger = { warn: vi.fn() };

/** The repository's all-or-nothing add, without the window expiry. */
const meter = () => {
  const totals = new Map<string, number>();
  return {
    totals,
    tryAddWithinLimitFixedWindow: vi.fn(async (key: string, amount: number, limit: number) => {
      const next = (totals.get(key) ?? 0) + amount;
      const success = next <= limit;
      if (success) totals.set(key, next);
      return { success, count: totals.get(key) ?? 0, expiresAt: NOW };
    }),
    releaseFromFixedWindow: vi.fn(async (key: string, amount: number) => {
      totals.set(key, Math.max(0, (totals.get(key) ?? 0) - amount));
    }),
  };
};
const usdFor = (credits: number) => credits / CREDITS_PER_USD_COST;

const allowances = unchargedTurnAllowances({});

describe('unchargedTurnAllowances', () => {
  it('defaults to the shipped amounts', () => {
    expect(allowances).toEqual({
      paid: 12_000,
      free: 2_000,
      newAccount: 500,
      sharedEstablished: 200_000,
      sharedNewAccounts: 40_000,
    });
  });

  it('reads the admin settings', () => {
    expect(
      unchargedTurnAllowances({
        unchargedTurnPaidDailyCredits: '900',
        unchargedTurnFreeDailyCredits: '80',
        unchargedTurnNewAccountDailyCredits: '0',
        unchargedTurnEstablishedSharedDailyCredits: '7000',
        unchargedTurnNewAccountsSharedDailyCredits: '600',
      })
    ).toEqual({ paid: 900, free: 80, newAccount: 0, sharedEstablished: 7000, sharedNewAccounts: 600 });
  });
});

describe('claimEmptyTurnWaiver', () => {
  const claim = (cache: ReturnType<typeof meter>, over: Partial<Parameters<typeof claimEmptyTurnWaiver>[0]> = {}) =>
    claimEmptyTurnWaiver(
      { user: established, hasPaidPlan: true, costUsd: usdFor(2_000), allowances, now: NOW, ...over },
      { cache, logger }
    );

  it('waives turns until the daily allowance is used, then stops', async () => {
    const cache = meter();
    const results = [];
    for (let turn = 0; turn < 7; turn++) results.push(await claim(cache));
    expect(results).toEqual([1, 1, 1, 1, 1, 1, 0]);
  });

  it('grants no more than the allowance to concurrent turns', async () => {
    const cache = meter();
    const results = await Promise.all(Array.from({ length: 20 }, () => claim(cache)));
    expect(results.reduce((sum, share) => sum + share, 0)).toBe(6);
  });

  it('counts a cheap turn as at least a tenth of the allowance', async () => {
    const cache = meter();
    const results = [];
    for (let turn = 0; turn < 12; turn++) results.push(await claim(cache, { costUsd: usdFor(1) }));
    expect(results.filter(Boolean)).toHaveLength(10);
  });

  it('covers a turn that costs more than the allowance only up to the allowance', async () => {
    const cache = meter();
    expect(await claim(cache, { costUsd: usdFor(allowances.paid * 4) })).toBe(0.25);
    expect(await claim(cache)).toBe(0);
  });

  it('covers the last turn with what is left of the allowance', async () => {
    const cache = meter();
    await claim(cache, { costUsd: usdFor(allowances.paid - 500) });
    expect(await claim(cache)).toBe(0.25);
    expect(await claim(cache)).toBe(0);
  });

  it('never covers more than the allowance in total for concurrent large turns', async () => {
    const cache = meter();
    const cost = 5_000;
    const shares = await Promise.all(Array.from({ length: 20 }, () => claim(cache, { costUsd: usdFor(cost) })));
    expect(shares.reduce((sum, share) => sum + share * cost, 0)).toBeLessThanOrEqual(allowances.paid);
  });

  describe('across all users', () => {
    const newAccount = (id: number) => ({ id: `new${id}`, createdAt: new Date(NOW.getTime() - DAY_MS) });
    const spend = async (cache: ReturnType<typeof meter>, count: number, over: (id: number) => object) => {
      let covered = 0;
      for (let id = 0; id < count; id++) covered += await claim(cache, over(id));
      return covered;
    };

    it('stops covering new accounts at their shared daily limit, and still covers established ones', async () => {
      const cache = meter();
      const perAccount = allowances.newAccount;
      const accounts = allowances.sharedNewAccounts / perAccount;
      const over = (id: number) => ({ user: newAccount(id), costUsd: usdFor(perAccount) });
      expect(await spend(cache, accounts + 20, over)).toBe(accounts);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[EMPTY_TURN_SHARED_LIMIT]'), expect.anything());
      expect(await claim(cache)).toBe(1);
    });

    it('counts a cheap turn against the shared limit by a small fixed amount, whatever the plan', async () => {
      const cache = meter();
      await claim(cache, { costUsd: usdFor(1) });
      expect(cache.totals.get('empty-turn-waiver-shared:established')).toBe(50);
    });

    it('covers nothing on a shared limit of 0, and leaves the user allowance as it was', async () => {
      const cache = meter();
      expect(await claim(cache, { allowances: { ...allowances, sharedEstablished: 0 } })).toBe(0);
      expect(cache.totals.get('empty-turn-waiver:user1')).toBe(0);
    });

    it('gives back the part of the user allowance that the shared limit did not cover', async () => {
      const cache = meter();
      const limit = allowances.sharedEstablished;
      cache.totals.set('empty-turn-waiver-shared:established', limit - 500);
      expect(await claim(cache)).toBe(0.25);
      expect(cache.totals.get('empty-turn-waiver:user1')).toBe(500);
      expect(await claim(cache)).toBe(0);
      expect(cache.totals.get('empty-turn-waiver:user1')).toBe(500);
    });

    it('stops covering established accounts at their shared daily limit', async () => {
      const cache = meter();
      const perAccount = allowances.paid;
      const accounts = Math.ceil(allowances.sharedEstablished / perAccount);
      const over = (id: number) => ({ user: { ...established, id: `user${id}` }, costUsd: usdFor(perAccount) });
      const covered = await spend(cache, accounts + 5, over);
      expect(covered * perAccount).toBeCloseTo(allowances.sharedEstablished);
    });
  });

  it.each([
    ['an established paid account', allowances.paid, {}],
    ['an established account with no paid plan', allowances.free, { hasPaidPlan: false }],
    [
      'a new account on a paid plan',
      allowances.newAccount,
      { user: { id: 'user1', createdAt: new Date(NOW.getTime() - DAY_MS) } },
    ],
    ['an account with no known age', allowances.newAccount, { user: { id: 'user1' } }],
  ])('gives %s its own allowance of %i', async (_label, limit, over) => {
    const cache = meter();
    expect(await claim(cache, { ...over, costUsd: usdFor(limit * 2) })).toBe(0.5);
    expect(await claim(cache, { ...over, costUsd: usdFor(1) })).toBe(0);
  });

  it('never waives a restricted account', async () => {
    const cache = meter();
    expect(await claim(cache, { user: { ...established, throttle: { tier: 'shadow' } } })).toBe(0);
    expect(cache.tryAddWithinLimitFixedWindow).not.toHaveBeenCalled();
  });

  it('keeps one allowance per user', async () => {
    const cache = meter();
    await claim(cache, { costUsd: usdFor(allowances.paid) });
    expect(await claim(cache)).toBe(0);
    expect(await claim(cache, { user: { ...established, id: 'user2' } })).toBe(1);
  });

  it('charges the turn when the allowance cannot be read', async () => {
    const cache = { ...meter(), tryAddWithinLimitFixedWindow: vi.fn().mockRejectedValue(new Error('db down')) };
    await expect(
      claimEmptyTurnWaiver(
        { user: established, hasPaidPlan: true, costUsd: 0.1, allowances, now: NOW },
        { cache, logger }
      )
    ).resolves.toBe(0);
    expect(logger.warn).toHaveBeenCalled();
  });

  it.each([0, Number.NaN])('waives nothing on an allowance of %s', async paid => {
    const cache = meter();
    expect(await claim(cache, { costUsd: 0, allowances: { ...allowances, paid } })).toBe(0);
    expect(cache.tryAddWithinLimitFixedWindow).not.toHaveBeenCalled();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])('refuses a cost it cannot price: %s', async costUsd => {
    expect(await claim(meter(), { costUsd })).toBe(0);
  });
});
