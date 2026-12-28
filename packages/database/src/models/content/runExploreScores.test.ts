import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { PublishedArtifact } from './PublishedArtifactModel';
import { runExploreScores } from './runExploreScores';
import { PublishedArtifactReaction } from './PublishedArtifactReactionModel';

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

  it('counts reactions into each period and rewrites the all-time totals from the rows', async () => {
    const page = await make({ dailyViews: [], reactionCounts: { hot: 9, useful: 9, beautiful: 9, mindblown: 9 } });
    const react = (type: string, userId: string, iso: string) =>
      PublishedArtifactReaction.collection.insertOne({
        publicId: page.publicId,
        userId,
        type,
        createdAt: new Date(iso),
      });
    await react('hot', 'u1', '2026-12-17T10:00:00Z'); // today
    await react('useful', 'u1', '2026-12-16T00:00:00Z'); // yesterday: still "today"
    await react('useful', 'u2', '2026-12-12T23:00:00Z'); // this week
    await react('hot', 'u2', '2026-11-18T00:00:00Z'); // day 30: this month
    await react('mindblown', 'u3', '2026-01-01T00:00:00Z'); // all time only

    await runExploreScores({ now: NOW });

    const stored = (await PublishedArtifact.findOne({ publicId: page.publicId }).lean())!;
    expect(stored.reactionCounts).toEqual({ hot: 2, useful: 2, beautiful: 0, mindblown: 1 });
    expect(stored.exploreStats!.day).toMatchObject({ hot: 1, useful: 1, views: 0, score: 10 });
    expect(stored.exploreStats!.week).toMatchObject({ hot: 1, useful: 2, score: 15 });
    expect(stored.exploreStats!.month).toMatchObject({ hot: 2, useful: 2, mindblown: 0, score: 20 });
  });

  it('gives a page with no reactions zero totals', async () => {
    const page = await make();
    await runExploreScores({ now: NOW });
    expect((await PublishedArtifact.findOne({ publicId: page.publicId }).lean())!.reactionCounts).toEqual({
      hot: 0,
      useful: 0,
      beautiful: 0,
      mindblown: 0,
    });
  });

  const teamPage = {
    tier: 'organization',
    scopeId: 'org1',
    visibility: 'organization',
    listedInExplore: false,
    listedForTeam: true,
  };
  const react = (publicId: string, userId: string, type: string) =>
    PublishedArtifactReaction.collection.insertOne({ publicId, userId, type, createdAt: NOW });

  it('corrects only the reaction totals of pages listed for a team', async () => {
    const page = await make({ ...teamPage, reactionCounts: { hot: 9, useful: 9, beautiful: 9, mindblown: 9 } });
    const updatedAt = (await PublishedArtifact.findById(page._id).lean())!.updatedAt;
    await react(page.publicId, 'u1', 'hot');

    expect(await runExploreScores({ now: NOW })).toEqual({ updated: 1 });

    const stored = (await PublishedArtifact.findById(page._id).lean())!;
    expect(stored.reactionCounts).toEqual({ hot: 1, useful: 0, beautiful: 0, mindblown: 0 });
    expect(stored.exploreStats).toBeUndefined();
    expect(stored.updatedAt).toEqual(updatedAt);
  });

  it('skips team pages that are not listed, and honors the page filter', async () => {
    const unlisted = await make({ ...teamPage, listedForTeam: false });
    const other = await make(teamPage);
    const wanted = await make(teamPage);

    expect(await runExploreScores({ now: NOW, publicIds: [wanted.publicId, unlisted.publicId] })).toEqual({
      updated: 1,
    });
    const countsOf = async (publicId: string) => (await PublishedArtifact.findOne({ publicId }).lean())!.reactionCounts;
    expect(await countsOf(wanted.publicId)).toBeDefined();
    expect(await countsOf(unlisted.publicId)).toBeUndefined();
    expect(await countsOf(other.publicId)).toBeUndefined();
  });
});
