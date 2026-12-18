import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { PublishedArtifact } from './PublishedArtifactModel';
import { runExploreScores } from './runExploreScores';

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

const NOW = new Date('2026-12-17T15:00:00Z');
let seq = 0;
const make = (over: Record<string, unknown> = {}) => {
  seq += 1;
  return PublishedArtifact.create({
    publicId: `pub-${seq}`,
    tier: 'user',
    scopeId: 'owner1',
    slug: `page-${seq}`,
    title: 'T',
    ownerId: 'owner1',
    visibility: 'public',
    listedInExplore: true,
    source: { kind: 'bundle' },
    dailyViews: [
      { day: '2026-12-17', count: 4 },
      { day: '2026-12-10', count: 6 },
    ],
    ...over,
  });
};
const statsOf = async (publicId: string) => (await PublishedArtifact.findOne({ publicId }).lean())!.exploreStats;

describe('runExploreScores', () => {
  it('stores each listed page its period stats', async () => {
    const page = await make();

    expect(await runExploreScores({ now: NOW })).toEqual({ updated: 1 });

    expect(await statsOf(page.publicId)).toMatchObject({
      computedAt: NOW,
      previousWeekViews: 6,
      day: { views: 4, score: 4 },
      week: { views: 4 },
      month: { views: 10, score: 10 },
    });
  });

  it('skips unlisted, non-public and deleted pages', async () => {
    const unlisted = await make({ listedInExplore: false });
    const nonPublic = await make({ visibility: 'private' });
    const deleted = await make({ deletedAt: new Date() });

    expect(await runExploreScores({ now: NOW })).toEqual({ updated: 0 });
    expect(await statsOf(unlisted.publicId)).toBeUndefined();
    expect(await statsOf(nonPublic.publicId)).toBeUndefined();
    expect(await statsOf(deleted.publicId)).toBeUndefined();
  });

  it('can be limited to some pages', async () => {
    const wanted = await make();
    const other = await make();

    await runExploreScores({ now: NOW, publicIds: [wanted.publicId] });

    expect(await statsOf(wanted.publicId)).toBeDefined();
    expect(await statsOf(other.publicId)).toBeUndefined();
  });

  it('leaves updatedAt alone and moves yesterday out of today after midnight', async () => {
    const page = await make({ dailyViews: [{ day: '2026-12-16', count: 9 }] });
    const updatedAt = (await PublishedArtifact.findById(page._id).lean())!.updatedAt;

    await runExploreScores({ now: NOW });
    expect((await statsOf(page.publicId))!.day.views).toBe(9);
    await runExploreScores({ now: new Date('2026-12-18T00:00:01Z') });

    expect((await statsOf(page.publicId))!.day.views).toBe(0);
    expect((await PublishedArtifact.findById(page._id).lean())!.updatedAt).toEqual(updatedAt);
  });
});
