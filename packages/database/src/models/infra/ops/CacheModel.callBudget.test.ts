import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cacheRepository, Cache } from './CacheModel';
import { setupMongoTest } from '../../../__test__/utils';

setupMongoTest();

// dropDatabase() between tests drops the unique index on `key` the racing first upserts rely on.
beforeEach(async () => {
  await Cache.syncIndexes();
});

afterEach(() => vi.restoreAllMocks());

const T0 = Date.parse('2026-01-15T12:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms);
const PEOPLE = { lane: 'people', limit: 12, laneLimit: 12, windowMs: 60_000 };
const REFRESH = { lane: 'refresh', limit: 12, laneLimit: 5, windowMs: 60_000 };
const PAUSE = { pauseMs: 30_000, backoffMs: 60_000, maxBackoffMs: 300_000, memoryMs: 900_000 };

const takeMany = async (n: number, params: typeof PEOPLE, clock?: Date) => {
  const results = await Promise.all(
    Array.from({ length: n }, () => cacheRepository.takeFromCallBudget('budget', params, clock))
  );
  return results.filter(r => r.granted).length;
};

describe('CacheRepository.takeFromCallBudget', () => {
  it('grants exactly the limit to 100 concurrent callers on the server clock', async () => {
    expect(await takeMany(100, PEOPLE)).toBe(12);
  });

  it('retries once when two first-ever callers race to create the row', async () => {
    const race = Object.assign(new Error('duplicate key'), { code: 11000 });
    const update = vi.spyOn(Cache.collection, 'findOneAndUpdate').mockRejectedValueOnce(race);
    expect((await cacheRepository.takeFromCallBudget('budget', PEOPLE)).granted).toBe(true);
    update.mockRejectedValueOnce(new Error('down'));
    await expect(cacheRepository.takeFromCallBudget('budget', PEOPLE)).rejects.toThrow('down');
  });

  it('opens again by itself on the server clock', async () => {
    const quick = { ...PEOPLE, limit: 1, laneLimit: 1, windowMs: 150 };
    const first = await cacheRepository.takeFromCallBudget('budget', quick);
    const refused = await cacheRepository.takeFromCallBudget('budget', quick);
    expect([first.granted, refused.granted]).toEqual([true, false]);
    await expect
      .poll(async () => (await cacheRepository.takeFromCallBudget('budget', quick)).granted, { interval: 25 })
      .toBe(true);
  });

  it('never fits two full bursts around a window edge', async () => {
    expect(await takeMany(20, PEOPLE, at(59_000))).toBe(12);
    // The next clock minute, 2 seconds later: a window counted per minute would allow 12 more.
    expect(await takeMany(20, PEOPLE, at(61_000))).toBe(0);
    expect(await takeMany(20, PEOPLE, at(118_999))).toBe(0);
    expect(await takeMany(20, PEOPLE, at(119_000))).toBe(12);
  });

  it('says exactly when the next call fits', async () => {
    await takeMany(5, PEOPLE, at(0));
    await takeMany(7, PEOPLE, at(20_000));
    const refused = await cacheRepository.takeFromCallBudget('budget', PEOPLE, at(30_000));
    expect(refused).toEqual({ granted: false, paused: false, retryAt: at(60_000) });
    expect(await takeMany(20, PEOPLE, refused.retryAt)).toBe(5);
  });

  it('keeps one lane inside its part, however much room the total has', async () => {
    expect(await takeMany(20, REFRESH, at(0))).toBe(5);
    expect((await cacheRepository.takeFromCallBudget('budget', REFRESH, at(10))).retryAt).toEqual(at(60_000));
    expect(await takeMany(20, PEOPLE, at(10))).toBe(7);
  });

  it('gives a lane nothing when others used the total', async () => {
    expect(await takeMany(12, PEOPLE, at(0))).toBe(12);
    expect(await takeMany(5, REFRESH, at(1))).toBe(0);
  });

  it('holds a call for one window at most after the clock steps back', async () => {
    expect(await takeMany(12, PEOPLE, at(3_600_000))).toBe(12);
    expect(await takeMany(12, PEOPLE, at(0))).toBe(0);
    expect(await takeMany(12, PEOPLE, at(60_000))).toBe(12);
  });

  it('keeps the row for cleanup well past its window', async () => {
    await cacheRepository.takeFromCallBudget('budget', PEOPLE, at(0));
    const row = await Cache.findOne({ key: 'budget' }).lean();
    expect(row?.expiresAt).toEqual(at(120_000));
    expect(row?.result).toEqual({
      calls: [{ lane: 'people', at: at(0) }],
      granted: true,
      paused: false,
      at: at(0),
    });
  });
});

describe('CacheRepository.pauseCallBudget', () => {
  it('refuses every lane until the pause ends, then opens', async () => {
    const { pausedUntil } = await cacheRepository.pauseCallBudget('budget', PAUSE, at(0));
    expect(pausedUntil).toEqual(at(30_000));
    for (const lane of [PEOPLE, REFRESH]) {
      expect(await cacheRepository.takeFromCallBudget('budget', lane, at(29_999))).toEqual({
        granted: false,
        paused: true,
        retryAt: at(30_000),
      });
    }
    expect(await takeMany(20, PEOPLE, at(30_000))).toBe(12);
  });

  it('counts concurrent limits as one event and never shortens a pause', async () => {
    const pauses = await Promise.all(
      Array.from({ length: 10 }, () => cacheRepository.pauseCallBudget('budget', PAUSE, at(0)))
    );
    expect(pauses.map(p => p.pausedUntil)).toEqual(Array.from({ length: 10 }, () => at(30_000)));
    const shorter = await cacheRepository.pauseCallBudget('budget', { ...PAUSE, pauseMs: 1 }, at(100));
    expect(shorter.pausedUntil).toEqual(at(30_000));
  });

  it('waits longer each time the limit comes back, up to a bound, and forgets after a quiet spell', async () => {
    const extras: number[] = [];
    let now = 0;
    for (let i = 0; i < 6; i++) {
      const { pausedUntil } = await cacheRepository.pauseCallBudget('budget', PAUSE, at(now));
      extras.push(pausedUntil.getTime() - at(now).getTime() - PAUSE.pauseMs);
      now = pausedUntil.getTime() - T0 + 1_000;
    }
    expect(extras).toEqual([0, 60_000, 180_000, 300_000, 300_000, 300_000]);

    now += PAUSE.memoryMs;
    const { pausedUntil } = await cacheRepository.pauseCallBudget('budget', PAUSE, at(now));
    expect(pausedUntil).toEqual(at(now + 30_000));
  });

  it('outlives the calls it was recorded with', async () => {
    await cacheRepository.takeFromCallBudget('budget', PEOPLE, at(0));
    await cacheRepository.pauseCallBudget('budget', PAUSE, at(0));
    const row = await Cache.findOne({ key: 'budget' }).lean();
    expect(row?.expiresAt).toEqual(at(30_000 + PAUSE.memoryMs));
  });
});

describe('CacheRepository.bookTurn', () => {
  const GAP = { slotMs: 12_000, graceMs: 180_000, openSlotEvery: 5, minGapMs: 120_000 };
  const book = (id: string, ms: number) => cacheRepository.bookTurn('turns', id, GAP, at(ms));

  it('lets a holder through once, then refuses until its turn', async () => {
    const both = await Promise.all([book('a', 0), book('a', 0)]);
    expect(both.filter(turn => turn.due)).toHaveLength(1);
    const next = both[0].nextTurnAt.getTime() - T0;
    expect(next).toBeGreaterThanOrEqual(120_000);
    expect(next).toBeLessThan(120_000 + 3 * 12_000);
    expect(await book('a', next - 1)).toEqual({ due: false, nextTurnAt: at(next) });
    expect((await book('a', next)).due).toBe(true);
  });

  it('gives concurrent holders separate slots, and leaves open slots for newcomers', async () => {
    const turns = await Promise.all(Array.from({ length: 40 }, (_, i) => book(`p${i}`, 0)));
    const slots = turns.map(turn => turn.nextTurnAt.getTime() / 12_000);
    expect(turns.every(turn => turn.due)).toBe(true);
    expect(new Set(slots).size).toBe(40);
    expect(slots.filter(slot => slot % 5 === 0)).toEqual([]);
  });

  it('rebooks to the first free slot at or after a time', async () => {
    await book('a', 0);
    const rebook = { slotMs: 12_000, graceMs: 180_000, openSlotEvery: 5, rebook: { notBefore: at(30_000) } };
    const a = await cacheRepository.bookTurn('turns', 'a', rebook, at(0));
    const b = await cacheRepository.bookTurn('turns', 'b', rebook, at(0));
    expect([a.nextTurnAt, b.nextTurnAt]).toEqual([at(36_000), at(48_000)]);
  });

  it('frees the place of a holder that did not come back', async () => {
    await book('gone', 0);
    await book('here', 600_000);
    const row = await Cache.findOne({ key: 'turns' }).lean();
    expect((row?.result as { turns: { id: string }[] }).turns.map(turn => turn.id)).toEqual(['here']);
  });
});
