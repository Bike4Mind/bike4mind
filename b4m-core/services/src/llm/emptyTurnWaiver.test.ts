import { describe, expect, it, vi } from 'vitest';
import { CREDITS_PER_USD_COST } from '@bike4mind/common';
import {
  claimEmptyTurnWaiver,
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
  };
};
const usdFor = (credits: number) => credits / CREDITS_PER_USD_COST;

it('sets the daily allowances', () => {
  expect([
    EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS,
    EMPTY_TURN_WAIVER_FREE_DAILY_CREDITS,
    EMPTY_TURN_WAIVER_NEW_ACCOUNT_DAILY_CREDITS,
  ]).toEqual([12_000, 2_000, 500]);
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
    expect(results).toEqual([true, true, true, true, true, true, false]);
  });

  it('grants no more than the allowance to concurrent turns', async () => {
    const cache = meter();
    const results = await Promise.all(Array.from({ length: 20 }, () => claim(cache)));
    expect(results.filter(Boolean)).toHaveLength(6);
  });

  it('counts a cheap turn as at least a tenth of the allowance', async () => {
    const cache = meter();
    const results = [];
    for (let turn = 0; turn < 12; turn++) results.push(await claim(cache, { costUsd: usdFor(1) }));
    expect(results.filter(Boolean)).toHaveLength(10);
  });

  it('refuses a single turn that costs more than the allowance', async () => {
    expect(await claim(meter(), { costUsd: usdFor(EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS + 1) })).toBe(false);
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
    expect(await claim(cache, { ...over, costUsd: usdFor(limit + 1) })).toBe(false);
    expect(await claim(cache, { ...over, costUsd: usdFor(limit) })).toBe(true);
  });

  it('never waives a restricted account', async () => {
    const cache = meter();
    expect(await claim(cache, { user: { ...established, throttle: { tier: 'shadow' } } })).toBe(false);
    expect(cache.tryAddWithinLimitFixedWindow).not.toHaveBeenCalled();
  });

  it('keeps one allowance per user', async () => {
    const cache = meter();
    await claim(cache, { costUsd: usdFor(EMPTY_TURN_WAIVER_PAID_DAILY_CREDITS) });
    expect(await claim(cache)).toBe(false);
    expect(await claim(cache, { user: { ...established, id: 'user2' } })).toBe(true);
  });

  it('charges the turn when the allowance cannot be read', async () => {
    const cache = { tryAddWithinLimitFixedWindow: vi.fn().mockRejectedValue(new Error('db down')) };
    await expect(
      claimEmptyTurnWaiver({ user: established, hasPaidPlan: true, costUsd: 0.1, now: NOW }, { cache, logger })
    ).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalled();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])('refuses a cost it cannot price: %s', async costUsd => {
    expect(await claim(meter(), { costUsd })).toBe(false);
  });
});
