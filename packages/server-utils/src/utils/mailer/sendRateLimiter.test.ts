import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getSettingsValue } = vi.hoisted(() => ({ getSettingsValue: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { getSettingsValue },
  cacheRepository: { reserveRateSlot: vi.fn() },
}));

import {
  acquireSendSlot,
  CAMPAIGN_RATE_SHARE,
  readSendRatePerSecond,
  resetSendRateCache,
  SendRateDeferredError,
  type RateSlotStore,
} from './sendRateLimiter';

/** Same slot arithmetic as cacheRepository.reserveRateSlot, on the (fake) local clock. */
function memoryStore(): RateSlotStore {
  const next = new Map<string, number>();
  return {
    async reserveRateSlot(key, intervalMs, maxWaitMs) {
      const now = Date.now();
      const slot = Math.max(now, next.get(key) ?? now);
      if (slot - now > maxWaitMs) return { granted: false, waitMs: slot - now };
      next.set(key, slot + intervalMs);
      return { granted: true, waitMs: slot - now };
    },
  };
}

describe('acquireSendSlot', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSendRateCache();
    getSettingsValue.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('keeps 1000 concurrent attempts at or under the cap in every rolling second', async () => {
    const store = memoryStore();
    const start = Date.now();
    const grantedAt: number[] = [];
    const all = Array.from({ length: 1000 }, () =>
      acquireSendSlot({ key: 'k', maxWaitMs: 1_000_000, ratePerSec: 10, store }).then(() => grantedAt.push(Date.now()))
    );
    await vi.runAllTimersAsync();
    await Promise.all(all);

    expect(grantedAt).toHaveLength(1000);
    grantedAt.sort((a, b) => a - b);
    let maxInWindow = 0;
    for (let i = 0, j = 0; i < grantedAt.length; i++) {
      while (grantedAt[i] - grantedAt[j] >= 1000) j++;
      maxInWindow = Math.max(maxInWindow, i - j + 1);
    }
    expect(maxInWindow).toBe(10);
    expect(grantedAt[grantedAt.length - 1] - start).toBe(99_900);
  });

  it('keeps sign-in mail moving while a campaign floods the send key, under the cap in every second', async () => {
    const store = memoryStore();
    const start = Date.now();
    const grantedAt: number[] = [];
    const otcWaits: number[] = [];
    // Campaign mail arriving bunched at the send worker (sendEmail.ts campaign horizon and retry window).
    const campaign = Array.from({ length: 100 }, () =>
      acquireSendSlot({ key: 'send', maxWaitMs: 1_000, retryForMs: 12_000, ratePerSec: 10, store }).then(() =>
        grantedAt.push(Date.now())
      )
    );
    const otc = [500, 3_000, 6_000].map(
      at =>
        new Promise<void>((resolve, reject) =>
          setTimeout(() => {
            const asked = Date.now();
            acquireSendSlot({ key: 'send', maxWaitMs: 8_000, ratePerSec: 10, store })
              .then(() => {
                grantedAt.push(Date.now());
                otcWaits.push(Date.now() - asked);
                resolve();
              })
              .catch(reject);
          }, at)
        )
    );
    await vi.runAllTimersAsync();
    await Promise.all([...campaign, ...otc]);

    expect(otcWaits).toHaveLength(3);
    // Never more than the campaign horizon plus one interval behind campaign mail.
    for (const wait of otcWaits) expect(wait).toBeLessThanOrEqual(1_100);
    grantedAt.sort((a, b) => a - b);
    let maxInWindow = 0;
    for (let i = 0, j = 0; i < grantedAt.length; i++) {
      while (grantedAt[i] - grantedAt[j] >= 1000) j++;
      maxInWindow = Math.max(maxInWindow, i - j + 1);
    }
    expect(maxInWindow).toBeLessThanOrEqual(10);
    expect(grantedAt).toHaveLength(103);
    expect(Math.max(...grantedAt) - start).toBeLessThan(12_000);
  });

  it('paces campaign publishes at the campaign share of the cap, leaving the rest free', async () => {
    const store = memoryStore();
    const grantedAt: number[] = [];
    const all = Array.from({ length: 80 }, () =>
      acquireSendSlot({
        key: 'publish',
        maxWaitMs: 1_000_000,
        rateShare: CAMPAIGN_RATE_SHARE,
        ratePerSec: 10,
        store,
      }).then(() => grantedAt.push(Date.now()))
    );
    await vi.runAllTimersAsync();
    await Promise.all(all);

    grantedAt.sort((a, b) => a - b);
    let maxInWindow = 0;
    for (let i = 0, j = 0; i < grantedAt.length; i++) {
      while (grantedAt[i] - grantedAt[j] >= 1000) j++;
      maxInWindow = Math.max(maxInWindow, i - j + 1);
    }
    expect(CAMPAIGN_RATE_SHARE).toBeLessThan(1);
    expect(maxInWindow).toBe(8);
  });

  it('with a retry window, never holds a slot further out than maxWaitMs and reports the backlog on giving up', async () => {
    const store = memoryStore();
    for (let i = 0; i < 50; i++)
      await acquireSendSlot({ key: 'k', maxWaitMs: 1_000_000, ratePerSec: 10, store, sleep: async () => {} });
    const reserve = vi.spyOn(store, 'reserveRateSlot');
    const pending = acquireSendSlot({ key: 'k', maxWaitMs: 1_000, retryForMs: 2_000, ratePerSec: 10, store });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'SendRateDeferredError', nextSlotInMs: 3_000 });
    await vi.runAllTimersAsync();
    await assertion;
    expect(reserve.mock.calls.length).toBeGreaterThan(1);
  });

  it('defers without taking a slot when the next one is past maxWaitMs', async () => {
    const store = memoryStore();
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        acquireSendSlot({ key: 'k', maxWaitMs: 250, ratePerSec: 10, store, sleep: async () => {} })
      )
    );
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected', 'rejected']);
    expect((results[4] as PromiseRejectedResult).reason).toBeInstanceOf(SendRateDeferredError);
    // The refused callers left the schedule untouched: the next slot is still 300ms out.
    await expect(
      acquireSendSlot({ key: 'k', maxWaitMs: 400, ratePerSec: 10, store, sleep: async () => {} })
    ).resolves.toBe(300);
  });

  it('paces separate keys independently', async () => {
    const store = memoryStore();
    const sleep = async () => {};
    await acquireSendSlot({ key: 'a', maxWaitMs: 0, ratePerSec: 1, store, sleep });
    await expect(acquireSendSlot({ key: 'b', maxWaitMs: 0, ratePerSec: 1, store, sleep })).resolves.toBe(0);
    await expect(acquireSendSlot({ key: 'a', maxWaitMs: 0, ratePerSec: 1, store, sleep })).rejects.toBeInstanceOf(
      SendRateDeferredError
    );
  });

  it('reads the configured rate, caches it, and falls back to 10 for unusable values', async () => {
    getSettingsValue.mockResolvedValueOnce(25);
    expect(await readSendRatePerSecond(0)).toBe(25);
    expect(await readSendRatePerSecond(29_999)).toBe(25);
    expect(getSettingsValue).toHaveBeenCalledTimes(1);

    for (const bad of [undefined, 0, -3, Number.NaN]) {
      resetSendRateCache();
      getSettingsValue.mockResolvedValueOnce(bad);
      expect(await readSendRatePerSecond(0)).toBe(10);
    }
  });
});
