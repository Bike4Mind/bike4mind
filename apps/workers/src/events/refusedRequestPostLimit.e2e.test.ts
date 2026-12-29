import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { Cache, cacheRepository } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

const connectRelayDb = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./relayDb', () => ({ connectRelayDb }));

import {
  PATH_CHANGE_SHARE,
  POSTING_CLAIM_MS,
  REPOST_AFTER_MS,
  SETTLING_MS,
  VOLUME_CHANGE_FACTOR,
  claimPost,
  clearAlarmQuiet,
  describeChange,
  markAlarmQuiet,
  settlePost,
  sourceKey,
  wasAlarmQuiet,
  type RefusedRequestSource,
} from './refusedRequestPostLimit';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  // The unique key is what makes two first claims exclusive.
  await Cache.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
afterEach(async () => {
  vi.useRealTimers();
  connectRelayDb.mockReset().mockResolvedValue(undefined);
  await Cache.deleteMany({});
});

const IP = '198.51.100.1';
const source = (over: Partial<RefusedRequestSource> = {}): RefusedRequestSource => ({
  ip: IP,
  peak: 120,
  busiestMinute: 40,
  paths: new Map([
    ['/api/a', 100],
    ['/api/b', 20],
  ]),
  ...over,
});
async function post(over?: Partial<RefusedRequestSource>) {
  const verdict = await claimPost(source(over));
  if (verdict.post && verdict.claim) await settlePost(verdict.claim, true);
  return verdict;
}
/** Moves only Date, so the driver's own timers keep running. */
const at = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: ms });

describe('one post per source per day', () => {
  it('posts a new source, then not a repeat, then again after a day', async () => {
    const start = Date.now();
    at(start);
    expect(await post()).toMatchObject({ post: true, reason: 'new' });
    at(start + REPOST_AFTER_MS - 1_000);
    expect(await post()).toEqual({ post: false, reason: 'repeat', postedAt: expect.any(Number) });
    at(start + REPOST_AFTER_MS + 1_000);
    expect(await post()).toMatchObject({ post: true, reason: 'new' });
  });

  it('posts a different source straight away', async () => {
    await post();
    expect(await post({ ip: '203.0.113.7' })).toMatchObject({ post: true, reason: 'new' });
  });

  it('posts a big change once, then compares with that', async () => {
    await post();
    expect(await post({ peak: 120 * VOLUME_CHANGE_FACTOR - 1, busiestMinute: 120 })).toEqual({
      post: false,
      reason: 'repeat',
      postedAt: expect.any(Number),
    });
    expect(await post({ peak: 360, busiestMinute: 120 })).toMatchObject({ post: true, reason: 'volume' });
    expect(await post({ peak: 360, busiestMinute: 120 })).toEqual({
      post: false,
      reason: 'repeat',
      postedAt: expect.any(Number),
    });

    const elsewhere = { peak: 120, paths: new Map([['/api/admin/x', 120]]) };
    expect(await post(elsewhere)).toMatchObject({ post: true, reason: 'paths' });
    // Both patterns are known now, and the lower volume did not reset the baseline.
    expect(await post(elsewhere)).toEqual({ post: false, reason: 'repeat', postedAt: expect.any(Number) });
    expect(await post({ peak: 360, busiestMinute: 120 })).toEqual({
      post: false,
      reason: 'repeat',
      postedAt: expect.any(Number),
    });
  });

  it('does not post a steady source again because its first window was still filling', async () => {
    const start = Date.now();
    const minutes = (count: number) => start + count * 60_000;
    at(start);
    await post({ peak: 120 });
    at(minutes(10));
    expect(await post({ peak: 520 })).toMatchObject({ post: false, reason: 'repeat' });
    at(minutes(14));
    expect(await post({ peak: 600 })).toMatchObject({ post: false, reason: 'repeat' });
    // The filled window is the baseline from here on, and the day still counts from the post.
    at(start + SETTLING_MS + 60_000);
    expect(await post({ peak: 610 })).toMatchObject({ post: false, reason: 'repeat' });
    expect(await post({ peak: 1_800 })).toMatchObject({ post: true, reason: 'volume' });
  });

  it('posts a source that speeds up while its first window is still filling', async () => {
    await post();
    expect(await post({ peak: 600, busiestMinute: 120 })).toMatchObject({ post: true, reason: 'volume' });
  });

  it('posts once when several invocations see the same new source or the same change', async () => {
    const first = await Promise.all(Array.from({ length: 5 }, () => claimPost(source())));
    const winner = first.filter(verdict => verdict.post);
    expect(winner).toHaveLength(1);
    if (winner[0].post && winner[0].claim) await settlePost(winner[0].claim, true);

    const changed = await Promise.all(
      Array.from({ length: 5 }, () => claimPost(source({ peak: 900, busiestMinute: 300 })))
    );
    expect(changed.filter(verdict => verdict.post)).toHaveLength(1);
  });

  it('gives the claim back when the post fails, keeping what was posted before', async () => {
    const failed = await claimPost(source());
    if (failed.post && failed.claim) await settlePost(failed.claim, false);
    expect(await post()).toMatchObject({ post: true, reason: 'new' });

    const failedChange = await claimPost(source({ peak: 900, busiestMinute: 300 }));
    if (failedChange.post && failedChange.claim) await settlePost(failedChange.claim, false);
    expect(await post()).toEqual({ post: false, reason: 'repeat', postedAt: expect.any(Number) });
    expect(await post({ peak: 900, busiestMinute: 300 })).toMatchObject({ post: true, reason: 'volume' });
  });

  it('lets a claim that was never settled lapse', async () => {
    const start = Date.now();
    at(start);
    await claimPost(source());
    expect(await claimPost(source())).toEqual({ post: false, reason: 'claimed-elsewhere', postedAt: start });
    at(start + POSTING_CLAIM_MS + 1_000);
    expect(await claimPost(source())).toMatchObject({ post: true, reason: 'new' });
  });

  it('posts when the store cannot be reached, read or written', async () => {
    await post();
    const unavailable = { post: true, reason: 'store-unavailable' };
    connectRelayDb.mockRejectedValueOnce(new Error('db down'));
    expect(await claimPost(source())).toEqual(unavailable);

    const claimDedup = vi.spyOn(cacheRepository, 'claimDedup').mockRejectedValueOnce(new Error('write failed'));
    expect(await claimPost(source())).toEqual(unavailable);
    claimDedup.mockRestore();

    await Cache.updateOne({ key: sourceKey(IP) }, { $set: { result: { unexpected: true } } });
    expect(await claimPost(source())).toEqual(unavailable);
  });

  it('stores no raw address and an expiry', async () => {
    await post();
    const row = await Cache.findOne({}).lean();
    expect(JSON.stringify(row)).not.toContain(IP);
    expect(row?.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });
});

describe('describeChange', () => {
  const now = 1_000_000_000;
  const posted = { peak: 100, busiestMinute: 40, paths: ['/api/a'], at: now - SETTLING_MS - 1 };
  const paths = (known: number, unseen: number) =>
    source({
      peak: 100,
      paths: new Map([
        ['/api/a', known],
        ['/api/new', unseen],
      ]),
    });

  it('counts the share of requests on unseen paths, not how many paths there are', () => {
    const unseen = PATH_CHANGE_SHARE * 100;
    expect(describeChange(posted, paths(100 - unseen, unseen), now)?.reason).toBe('paths');
    expect(describeChange(posted, paths(101 - unseen, unseen - 1), now)).toBeUndefined();
    const manyRare = new Map([['/api/a', 100], ...Array.from({ length: 25 }, (_, i) => [`/api/${i}`, 1] as const)]);
    expect(describeChange(posted, source({ peak: 100, paths: manyRare }), now)).toBeUndefined();
  });

  it('compares volume only when either side has no paths', () => {
    expect(describeChange(posted, source({ peak: 100, paths: undefined }), now)).toBeUndefined();
    expect(describeChange({ ...posted, paths: [] }, paths(0, 100), now)).toBeUndefined();
  });
});

describe('recovery of an alarm that was not posted', () => {
  it('is quiet once, and only while the alarm was not posted', async () => {
    expect(await wasAlarmQuiet('alarm')).toBe(false);
    await markAlarmQuiet('alarm');
    expect(await wasAlarmQuiet('alarm')).toBe(true);
    expect(await wasAlarmQuiet('alarm')).toBe(false);
    await markAlarmQuiet('alarm');
    await clearAlarmQuiet('alarm');
    expect(await wasAlarmQuiet('alarm')).toBe(false);
  });

  it('is announced when the store cannot say', async () => {
    await markAlarmQuiet('alarm');
    connectRelayDb.mockRejectedValueOnce(new Error('db down'));
    expect(await wasAlarmQuiet('alarm')).toBe(false);
  });
});
