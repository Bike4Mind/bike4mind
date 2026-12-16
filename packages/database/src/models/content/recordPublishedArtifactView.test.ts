import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { DAILY_VIEWS_KEPT } from '@bike4mind/common';
import { createMongoServer } from '../../__test__/createMongoServer';
import { PublishedArtifact } from './PublishedArtifactModel';
import { recordPublishedArtifactView } from './recordPublishedArtifactView';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

const makePage = (over: Record<string, unknown> = {}) =>
  PublishedArtifact.create({
    publicId: 'pub-1',
    tier: 'user',
    scopeId: 'owner-1',
    slug: 'slug-1',
    title: 'T',
    ownerId: 'owner-1',
    visibility: 'public',
    source: { kind: 'bundle' },
    ...over,
  });

const read = () => PublishedArtifact.findOne({ publicId: 'pub-1' }).lean();

describe('recordPublishedArtifactView', () => {
  it("bumps today's bucket, the counters and lastViewedAt in one view", async () => {
    await makePage();
    const now = new Date('2026-12-15T10:00:00Z');

    await recordPublishedArtifactView({ publicId: 'pub-1' }, { inc: { viewCount: 1 } }, now);
    await recordPublishedArtifactView({ publicId: 'pub-1' }, { inc: { viewCount: 1 } }, now);

    const page = await read();
    expect(page?.viewCount).toBe(2);
    expect(page?.dailyViews).toEqual([{ day: '2026-12-15', count: 2 }]);
    expect(page?.lastViewedAt).toEqual(now);
  });

  it('appends a bucket on a new UTC day', async () => {
    await makePage({ dailyViews: [{ day: '2026-12-14', count: 5 }] });
    const now = new Date('2026-12-15T00:00:01Z');

    await recordPublishedArtifactView({ publicId: 'pub-1' }, { inc: { viewCount: 1 } }, now);

    const page = await read();
    expect(page?.dailyViews).toEqual([
      { day: '2026-12-14', count: 5 },
      { day: '2026-12-15', count: 1 },
    ]);
  });

  it(`keeps only the last ${DAILY_VIEWS_KEPT} days, dropping the oldest`, async () => {
    const full = Array.from({ length: DAILY_VIEWS_KEPT }, (_, index) => ({
      day: new Date(Date.UTC(2026, 10, 1 + index)).toISOString().slice(0, 10),
      count: 1,
    }));
    await makePage({ dailyViews: full });

    await recordPublishedArtifactView(
      { publicId: 'pub-1' },
      { inc: { viewCount: 1 } },
      new Date('2026-12-15T09:00:00Z')
    );

    const days = (await read())?.dailyViews?.map(bucket => bucket.day) ?? [];
    expect(days).toHaveLength(DAILY_VIEWS_KEPT);
    expect(days[0]).toBe(full[1].day);
    expect(days.at(-1)).toBe('2026-12-15');
  });

  it("writes the caller's array-filtered share-link counters in the same update", async () => {
    const entryId = new Types.ObjectId();
    await makePage({ shareTokens: [{ _id: entryId, token: 'tok' }], dailyViews: [{ day: '2026-12-15', count: 1 }] });
    const now = new Date('2026-12-15T12:00:00Z');

    await recordPublishedArtifactView(
      { publicId: 'pub-1' },
      {
        inc: { viewCount: 1, 'shareTokens.$[entry].viewCount': 1 },
        set: { 'shareTokens.$[entry].lastViewedAt': now },
        arrayFilters: [{ 'entry._id': entryId }],
      },
      now
    );

    const page = await read();
    expect(page?.dailyViews).toEqual([{ day: '2026-12-15', count: 2 }]);
    expect(page?.shareTokens?.[0]).toMatchObject({ viewCount: 1, lastViewedAt: now });
  });

  it('writes nothing when the filter matches no page', async () => {
    await makePage();

    await recordPublishedArtifactView({ publicId: 'pub-1', deletedAt: { $ne: null } }, { inc: { viewCount: 1 } });

    const page = await read();
    expect(page?.viewCount).toBe(0);
    expect(page?.dailyViews).toBeUndefined();
    expect(page?.lastViewedAt).toBeNull();
  });

  it('counts every view when many first views of a day land at once', async () => {
    await makePage();
    const now = new Date('2026-12-15T10:00:00Z');

    await Promise.all(
      Array.from({ length: 25 }, () =>
        recordPublishedArtifactView({ publicId: 'pub-1' }, { inc: { viewCount: 1 } }, now)
      )
    );

    const page = await read();
    expect(page?.viewCount).toBe(25);
    expect(page?.dailyViews).toEqual([{ day: '2026-12-15', count: 25 }]);
  });

  it('keeps a bucket recorded after a page without the field was loaded when that page is saved', async () => {
    await makePage();
    await PublishedArtifact.updateOne({ publicId: 'pub-1' }, { $unset: { dailyViews: 1 } });
    const loaded = await PublishedArtifact.findOne({ publicId: 'pub-1' });
    expect(loaded?.dailyViews).toBeUndefined();

    await recordPublishedArtifactView(
      { publicId: 'pub-1' },
      { inc: { viewCount: 1 } },
      new Date('2026-12-15T10:00:00Z')
    );
    loaded!.title = 'Renamed';
    await loaded!.save();

    expect((await read())?.dailyViews).toEqual([{ day: '2026-12-15', count: 1 }]);
  });
});
