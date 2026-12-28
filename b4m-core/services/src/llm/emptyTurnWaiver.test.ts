import { describe, expect, it, vi } from 'vitest';
import { CREDITS_PER_USD_COST } from '@bike4mind/common';
import {
  claimEmptyTurnWaiver,
  EMPTY_TURN_WAIVER_NEW_ACCOUNTS_SHARED_DAILY_CREDITS,
  EMPTY_TURN_WAIVER_ESTABLISHED_SHARED_DAILY_CREDITS,
  EMPTY_TURN_WAIVER_FREE_DAILY_CREDITS,
  EMPTY_TURN_WAIVER_NEW_ACCOUNT_DAILY_CREDITS,
  EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS,
} from './emptyTurnWaiver';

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

it('sets the daily allowances', () => {
  expect([
    EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS,
    EMPTY_TURN_WAIVER_FREE_DAILY_CREDITS,
    EMPTY_TURN_WAIVER_NEW_ACCOUNT_DAILY_CREDITS,
  ]).toEqual([12_000, 2_000, 500]);
  expect([
    EMPTY_TURN_WAIVER_ESTABLISHED_SHARED_DAILY_CREDITS,
    EMPTY_TURN_WAIVER_NEW_ACCOUNTS_SHARED_DAILY_CREDITS,
  ]).toEqual([200_000, 40_000]);
});

describe('claimEmptyTurnWaiver', () => {
  const claim = (cache: ReturnType<typeof meter>, over: Partial<Parameters<typeof claimEmptyTurnWaiver>[0]> = {}) =>
    claimEmptyTurnWaiver(
      { user: established, hasPaidPlan: true, costUsd: usdFor(2_000), now: NOW, ...over },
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
    expect(await claim(cache, { costUsd: usdFor(EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS * 4) })).toBe(0.25);
    expect(await claim(cache)).toBe(0);
  });

  it('covers the last turn with what is left of the allowance', async () => {
    const cache = meter();
    await claim(cache, { costUsd: usdFor(EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS - 500) });
    expect(await claim(cache)).toBe(0.25);
    expect(await claim(cache)).toBe(0);
  });

  it('never covers more than the allowance in total for concurrent large turns', async () => {
    const cache = meter();
    const cost = 5_000;
    const shares = await Promise.all(Array.from({ length: 20 }, () => claim(cache, { costUsd: usdFor(cost) })));
    expect(shares.reduce((sum, share) => sum + share * cost, 0)).toBeLessThanOrEqual(
      EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS
    );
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
      const perAccount = EMPTY_TURN_WAIVER_NEW_ACCOUNT_DAILY_CREDITS;
      const accounts = EMPTY_TURN_WAIVER_NEW_ACCOUNTS_SHARED_DAILY_CREDITS / perAccount;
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

    it('gives back the part of the user allowance that the shared limit did not cover', async () => {
      const cache = meter();
      const limit = EMPTY_TURN_WAIVER_ESTABLISHED_SHARED_DAILY_CREDITS;
      cache.totals.set('empty-turn-waiver-shared:established', limit - 500);
      expect(await claim(cache)).toBe(0.25);
      expect(cache.totals.get('empty-turn-waiver:user1')).toBe(500);
      expect(await claim(cache)).toBe(0);
      expect(cache.totals.get('empty-turn-waiver:user1')).toBe(500);
    });

    it('stops covering established accounts at their shared daily limit', async () => {
      const cache = meter();
      const perAccount = EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS;
      const accounts = Math.ceil(EMPTY_TURN_WAIVER_ESTABLISHED_SHARED_DAILY_CREDITS / perAccount);
      const over = (id: number) => ({ user: { ...established, id: `user${id}` }, costUsd: usdFor(perAccount) });
      const covered = await spend(cache, accounts + 5, over);
      expect(covered * perAccount).toBeCloseTo(EMPTY_TURN_WAIVER_ESTABLISHED_SHARED_DAILY_CREDITS);
    });
  });

  it.each([
    ['an established paid account', EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS, {}],
    ['an established account with no paid plan', EMPTY_TURN_WAIVER_FREE_DAILY_CREDITS, { hasPaidPlan: false }],
    [
      'a new account on a paid plan',
      EMPTY_TURN_WAIVER_NEW_ACCOUNT_DAILY_CREDITS,
      { user: { id: 'user1', createdAt: new Date(NOW.getTime() - DAY_MS) } },
    ],
    ['an account with no known age', EMPTY_TURN_WAIVER_NEW_ACCOUNT_DAILY_CREDITS, { user: { id: 'user1' } }],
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
    await claim(cache, { costUsd: usdFor(EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS) });
    expect(await claim(cache)).toBe(0);
    expect(await claim(cache, { user: { ...established, id: 'user2' } })).toBe(1);
  });

  it('charges the turn when the allowance cannot be read', async () => {
    const cache = { ...meter(), tryAddWithinLimitFixedWindow: vi.fn().mockRejectedValue(new Error('db down')) };
    await expect(
      claimEmptyTurnWaiver({ user: established, hasPaidPlan: true, costUsd: 0.1, now: NOW }, { cache, logger })
    ).resolves.toBe(0);
    expect(logger.warn).toHaveBeenCalled();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])('refuses a cost it cannot price: %s', async costUsd => {
    expect(await claim(meter(), { costUsd })).toBe(0);
  });
});
