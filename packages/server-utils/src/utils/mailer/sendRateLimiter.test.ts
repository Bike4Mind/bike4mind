import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getSettingsValue } = vi.hoisted(() => ({ getSettingsValue: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { getSettingsValue },
  cacheRepository: { reserveRateSlot: vi.fn() },
}));

import {
  acquireSendSlot,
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
