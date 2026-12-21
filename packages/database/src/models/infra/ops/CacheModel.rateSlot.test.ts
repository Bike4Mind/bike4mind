import { describe, it, expect, beforeEach } from 'vitest';
import { cacheRepository, Cache } from './CacheModel';
import { setupMongoTest } from '../../../__test__/utils';

setupMongoTest();

// dropDatabase() between tests drops the unique index on `key` the racing first upserts rely on.
beforeEach(async () => {
  await Cache.syncIndexes();
});

describe('CacheRepository.reserveRateSlot', () => {
  it('spaces 200 concurrent reservations at least one interval apart, each slot handed out once', async () => {
    const intervalMs = 7;
    const results = await Promise.all(
      Array.from({ length: 200 }, () => cacheRepository.reserveRateSlot('rate:concurrent', intervalMs, 60_000))
    );

    expect(results.every(r => r.granted)).toBe(true);
    const slots = results.map(r => r.slotAt.getTime()).sort((a, b) => a - b);
    expect(new Set(slots).size).toBe(200);
    for (let i = 1; i < slots.length; i++) {
      expect(slots[i] - slots[i - 1]).toBeGreaterThanOrEqual(intervalMs);
    }
  });

  it('refuses a slot past maxWaitMs without moving the schedule', async () => {
    const first = await cacheRepository.reserveRateSlot('rate:refuse', 10_000, 5_000);
    expect(first).toMatchObject({ granted: true, waitMs: 0 });

    const refused = await cacheRepository.reserveRateSlot('rate:refuse', 10_000, 5_000);
    expect(refused.granted).toBe(false);
    expect(refused.slotAt.getTime()).toBe(first.slotAt.getTime() + 10_000);

    const again = await cacheRepository.reserveRateSlot('rate:refuse', 10_000, 20_000);
    expect(again.granted).toBe(true);
    expect(again.slotAt.getTime()).toBe(refused.slotAt.getTime());
  });

  it('keeps the row for cleanup past its last slot', async () => {
    const { slotAt } = await cacheRepository.reserveRateSlot('rate:ttl', 100, 1_000);
    const row = await Cache.findOne({ key: 'rate:ttl' }).lean();
    expect(row?.expiresAt.getTime()).toBe(slotAt.getTime() + 100 + 60_000);
  });
});
