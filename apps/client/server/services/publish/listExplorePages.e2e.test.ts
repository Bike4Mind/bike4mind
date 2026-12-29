import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import {
  EXPLORE_PUBLIC_SKIP_MAX,
  ExplorePublicResponseSchema,
  ExploreQuerySchema,
  type ExploreQuery,
  type ExploreStats,
} from '@bike4mind/common';
import { PublishedArtifact, PublishedArtifactReaction } from '@bike4mind/database';

const { getSignedUrl } = vi.hoisted(() => ({
  getSignedUrl: vi.fn(async (key: string) => `https://signed.test/${key}`),
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({ getSignedUrl }),
}));

import { listExplorePages, listPublicExplorePages } from './listExplorePages';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: MongoMemoryServer;
beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});
afterEach(async () => {
  vi.clearAllMocks();
  await mongoose.connection.dropDatabase();
});

const NOW = new Date('2026-12-17T15:00:00Z');
const VERSION = 'a'.repeat(64);
const users = () => mongoose.connection.collection('users');

async function makeUser(fields: Record<string, unknown> = {}): Promise<string> {
  const _id = new Types.ObjectId();
  await users().insertOne({ _id, ...fields });
  return _id.toHexString();
}

const period = (views: number, over: Partial<ExploreStats['day']> = {}) => ({
  views,
  score: views,
  hot: 0,
  useful: 0,
  beautiful: 0,
  mindblown: 0,
  ...over,
});
const stats = (day: number, week = day, extra: Partial<ExploreStats> = {}): ExploreStats => ({
  computedAt: NOW,
  previousWeekViews: 0,
  day: period(day),
  week: period(week),
  month: period(week),
  ...extra,
});

let seq = 0;
async function makePage(ownerId: string, over: Record<string, unknown> = {}) {
  seq += 1;
  const publicId = `pub${seq}`;
  await PublishedArtifact.create({
    publicId,
    tier: 'user',
    scopeId: ownerId,
    slug: `page-${seq}`,
    title: `Page ${seq}`,
    ownerId,
    visibility: 'public',
    listedInExplore: true,
    source: { kind: 'bundle' },
    publishedAt: new Date(NOW.getTime() - seq * 60_000),
    sha256Index: VERSION,
    ...over,
  });
  return publicId;
}

const list = (viewerId: string, raw: Record<string, string> = {}) =>
  listExplorePages({ viewerId, teamId: null, query: ExploreQuerySchema.parse(raw) as ExploreQuery, now: NOW });
const ids = (result: Awaited<ReturnType<typeof list>>) => result.items.map(item => item.publicId);

describe('listExplorePages (real database)', () => {
  it('lists only listed, public, ungated pages of live owners', async () => {
    const ana = await makeUser({ name: 'Ana Lima', username: 'ana' });
    const banned = await makeUser({ name: 'Gone', isBanned: true });
    const listed = await makePage(ana);
    await makePage(ana, { listedInExplore: false });
    await makePage(ana, { visibility: 'private' });
    await makePage(ana, { accessGate: { kind: 'passphrase', hash: 'x' } });
    await makePage(banned);

    expect(ids(await list(ana, { tab: 'new' }))).toEqual([listed]);
  });

  it('ranks Trending by the stored score for the period, unscored pages last', async () => {
    const owner = await makeUser({ name: 'Ana Lima' });
    const unscored = await makePage(owner);
    const low = await makePage(owner, { exploreStats: stats(2, 50) });
    const high = await makePage(owner, { exploreStats: stats(9, 1) });

    expect(ids(await list(owner, { tab: 'trending', period: 'day' }))).toEqual([high, low, unscored]);
    expect(ids(await list(owner, { tab: 'trending', period: 'week' }))).toEqual([low, high, unscored]);
  });

  it('ranks Most viewed and a reaction lens, newest first on ties', async () => {
    const owner = await makeUser({ name: 'Ana Lima' });
    const newer = await makePage(owner, { exploreStats: stats(5) });
    const older = await makePage(owner, { exploreStats: stats(5) });
    const most = await makePage(owner, { exploreStats: stats(8) });
    const useful = await makePage(owner, {
      exploreStats: { ...stats(1), day: period(1, { useful: 3 }) },
    });

    expect(ids(await list(owner, { tab: 'views' }))).toEqual([most, newer, older, useful]);
    expect(ids(await list(owner, { tab: 'views', lens: 'useful' }))[0]).toBe(useful);
  });

  it('ranks a lens on New by all-time counts', async () => {
    const owner = await makeUser({ name: 'Ana Lima' });
    const recent = await makePage(owner, { exploreStats: { ...stats(1), month: period(1, { hot: 9 }) } });
    const allTime = await makePage(owner, { reactionCounts: { hot: 20, useful: 0, beautiful: 0, mindblown: 0 } });

    expect(ids(await list(owner, { tab: 'new', lens: 'hot' }))).toEqual([allTime, recent]);
  });

  it('pages Most viewed past the first page without losing or repeating a page', async () => {
    const owner = await makeUser({ name: 'Ana Lima' });
    const byViews = [];
    for (let views = 6; views >= 1; views -= 1) byViews.push(await makePage(owner, { exploreStats: stats(views) }));

    const first = await list(owner, { tab: 'views', limit: '4' });
    const second = await list(owner, { tab: 'views', limit: '4', skip: String(first.nextSkip) });

    expect([...ids(first), ...ids(second)]).toEqual(byViews);
    expect(second.nextSkip).toBeNull();
  });

  it('pages with skip and limit and says where the next page starts', async () => {
    const owner = await makeUser({ name: 'Ana Lima' });
    const all = [];
    for (let i = 0; i < 5; i += 1) all.push(await makePage(owner));

    const first = await list(owner, { tab: 'new', limit: '2' });
    const last = await list(owner, { tab: 'new', limit: '2', skip: '4' });

    expect(ids(first)).toEqual(all.slice(0, 2));
    expect(first.nextSkip).toBe(2);
    expect(first.rail).toBeDefined();
    expect(ids(last)).toEqual(all.slice(4));
    expect(last.nextSkip).toBeNull();
    expect(last.rail).toBeUndefined();
  });

  it('narrows by tag and by a search that is matched literally', async () => {
    const owner = await makeUser({ name: 'Ana Lima' });
    const tagged = await makePage(owner, { tags: ['maps'] });
    const titled = await makePage(owner, { title: 'Chess (a+b) openings' });
    await makePage(owner, { title: 'Other' });

    expect(ids(await list(owner, { tab: 'new', tag: 'Maps' }))).toEqual([tagged]);
    expect(ids(await list(owner, { tab: 'new', q: '(a+b)' }))).toEqual([titled]);
  });

  it('matches a search against the creator name a card shows, never a login or an email', async () => {
    const viewer = await makeUser({ name: 'Viewer' });
    const named = await makeUser({ name: 'Ana Lima', username: 'ana_l', email: 'ana@example.com' });
    const loginOnly = await makeUser({ name: 'quasar', username: 'quasar' });
    const byAna = await makePage(named, { title: 'Untitled' });
    await makePage(loginOnly, { title: 'Untitled' });

    expect(ids(await list(viewer, { tab: 'new', q: 'lima' }))).toEqual([byAna]);
    expect(ids(await list(viewer, { tab: 'new', q: 'ana_l' }))).toEqual([]);
    expect(ids(await list(viewer, { tab: 'new', q: 'example.com' }))).toEqual([]);
    expect(ids(await list(viewer, { tab: 'new', q: 'quasar' }))).toEqual([]);
  });

  it('credits the owner by display name, never a login or an email', async () => {
    const named = await makeUser({ name: 'Ana Lima', username: 'ana' });
    const loginOnly = await makeUser({ name: 'ana2', username: 'ana2' });
    const emailOnly = await makeUser({ name: 'x@example.com' });
    await makePage(named);
    await makePage(loginOnly);
    await makePage(emailOnly);

    const names = (await list(named, { tab: 'new' })).items.map(item => item.publisher);
    expect(names.map(publisher => publisher.type === 'user' && publisher.displayName)).toEqual([
      'Ana Lima',
      expect.stringMatching(/ user$/),
      expect.stringMatching(/ user$/),
    ]);
  });

  it('builds the card fields', async () => {
    const owner = await makeUser({ name: 'Ana Lima' });
    const viewer = await makeUser({ name: 'Bo' });
    const publicId = await makePage(owner, {
      tags: ['maps'],
      viewCount: 40,
      dailyViews: [{ day: '2026-12-17', count: 3 }],
      exploreStats: { ...stats(3), day: period(3, { hot: 2 }) },
      reactionCounts: { hot: 5, useful: 0, beautiful: 1, mindblown: 0 },
    });
    await PublishedArtifactReaction.create({ publicId, userId: viewer, type: 'useful' });
    await PublishedArtifactReaction.create({ publicId, userId: viewer, type: 'hot' });
    await PublishedArtifactReaction.create({ publicId, userId: owner, type: 'beautiful' });

    const [item] = (await list(viewer, { tab: 'new' })).items;

    expect(item).toMatchObject({
      publicId,
      url: `/p/u/${owner}/page-${seq}`,
      kind: 'page',
      tags: ['maps'],
      viewCount: 40,
      periodViews: 3,
      dailyViews: [0, 0, 0, 0, 0, 0, 3],
      reactionCounts: { hot: 5, useful: 0, beautiful: 1, mindblown: 0 },
      myReactions: ['hot', 'useful'],
      isOwn: false,
      publisher: { type: 'user', id: owner, displayName: 'Ana Lima', avatarUrl: null },
    });
    expect(item).not.toHaveProperty('thumbnailUrl');
  });

  it('signs a thumbnail only when it shows the live version', async () => {
    const owner = await makeUser({ name: 'Ana Lima' });
    const current = await makePage(owner);
    await PublishedArtifact.updateOne(
      { publicId: current },
      { thumbnail: { key: `publish-thumbnails/${current}/${VERSION}.webp`, versionId: VERSION, renderedAt: NOW } }
    );
    const stale = await makePage(owner);
    await PublishedArtifact.updateOne(
      { publicId: stale },
      {
        thumbnail: {
          key: `publish-thumbnails/${stale}/${'b'.repeat(64)}.webp`,
          versionId: 'b'.repeat(64),
          renderedAt: NOW,
        },
      }
    );

    const items = (await list(owner, { tab: 'new' })).items;

    expect(items.find(item => item.publicId === current)?.thumbnailUrl).toBe(
      `https://signed.test/publish-thumbnails/${current}/${VERSION}.webp`
    );
    expect(items.find(item => item.publicId === stale)).not.toHaveProperty('thumbnailUrl');
    expect(getSignedUrl).toHaveBeenCalledTimes(1);
  });

  it('builds the rail from the whole listed set: top creators and tags with week-over-week growth', async () => {
    const ana = await makeUser({ name: 'Ana Lima' });
    const bo = await makeUser({ name: 'Bo Chen' });
    await makePage(ana, { tags: ['maps'], exploreStats: stats(10, 30, { previousWeekViews: 20 }) });
    await makePage(bo, { tags: ['maps', 'chess'], exploreStats: stats(1, 10, { previousWeekViews: 0 }) });
    await makePage(bo, { tags: ['chess'], exploreStats: stats(1, 5) });

    const { rail } = await list(ana, { tab: 'new', tag: 'chess' });

    expect(
      rail?.creators.map(creator => [
        creator.publisher.type === 'user' && creator.publisher.displayName,
        creator.pageCount,
        creator.periodViews,
      ])
    ).toEqual([
      ['Ana Lima', 1, 10],
      ['Bo Chen', 2, 2],
    ]);
    expect(rail?.tags).toEqual([
      { tag: 'maps', growthPercent: 100 },
      { tag: 'chess', growthPercent: null },
    ]);
  });
});

describe('listPublicExplorePages (real database)', () => {
  const EVERYONE = { exploreAudience: 'everyone' };
  const listPublic = (raw: Record<string, string> = {}) =>
    listPublicExplorePages({ query: ExploreQuerySchema.parse(raw) as ExploreQuery, now: NOW });

  // Each hidden page has its own owner, tag, title and more views than anything public, so a leak shows
  // in the list, creator search, the rail's creators or its tags.
  const HIDDEN: Array<[string, Record<string, unknown>, Record<string, unknown>?]> = [
    ['listed before owners could choose', { exploreAudience: undefined }],
    ['shown to members', { exploreAudience: 'members' }],
    ['unlisted', { listedInExplore: false }],
    ['private', { visibility: 'private' }],
    ['shared with a team', { visibility: 'organization' }],
    ['behind a passphrase', { accessGate: { kind: 'passphrase', passphraseHash: 'x' } }],
    ['taken down', { moderationStatus: 'taken_down' }],
    ['reported by enough people', { moderationStatus: 'reported', reportCount: 3 }],
    ["a banned owner's", {}, { isBanned: true }],
  ];

  it.each(HIDDEN)('never shows a page that is %s', async (_label, page, owner = {}) => {
    const ana = await makeUser({ name: 'Ana Lima' });
    const shown = await makePage(ana, { ...EVERYONE, tags: ['maps'], exploreStats: stats(1) });
    const hiddenOwner = await makeUser({ name: 'Zed Quill', ...owner });
    await makePage(hiddenOwner, {
      ...EVERYONE,
      title: 'Zephyr',
      tags: ['zephyr'],
      exploreStats: stats(99),
      ...page,
    });

    for (const tab of ['trending', 'new', 'views']) {
      const result = await listPublic({ tab });
      expect(result.items.map(item => item.publicId)).toEqual([shown]);
      expect(result.rail?.creators.map(creator => creator.publisher.displayName)).toEqual(['Ana Lima']);
      expect(result.rail?.tags.map(tag => tag.tag)).toEqual(['maps']);
    }
    expect((await listPublic({ q: 'quill' })).items).toEqual([]);
    expect((await listPublic({ q: 'zephyr' })).items).toEqual([]);
    expect((await listPublic({ tag: 'zephyr' })).items).toEqual([]);
  });

  it('counts only public pages in a creator total and a creator search', async () => {
    const ana = await makeUser({ name: 'Ana Lima' });
    const shown = await makePage(ana, { ...EVERYONE, exploreStats: stats(2) });
    await makePage(ana, { exploreStats: stats(50) });

    expect((await listPublic()).rail?.creators).toEqual([
      { publisher: { type: 'user', displayName: 'Ana Lima', avatarUrl: null }, pageCount: 1, periodViews: 2 },
    ]);
    expect((await listPublic({ q: 'lima' })).items.map(item => item.publicId)).toEqual([shown]);
  });

  it('answers with exactly its schema: nothing about a viewer, and no account id', async () => {
    const ana = await makeUser({ name: 'Ana Lima' });
    const publicId = await makePage(ana, { ...EVERYONE, tags: ['maps'], exploreStats: stats(3), viewCount: 3 });
    await PublishedArtifactReaction.create({ publicId, userId: ana, type: 'hot' });

    const result = await listPublic();

    // Parsing drops unknown keys, so equality means there were none.
    expect(ExplorePublicResponseSchema.parse(result)).toEqual(result);
    expect(result.items[0]).not.toHaveProperty('myReactions');
    expect(result.items[0]).not.toHaveProperty('isOwn');
    expect(result.items[0].publisher).not.toHaveProperty('id');
  });

  it('stops offering another page at the depth limit', async () => {
    const ana = await makeUser({ name: 'Ana Lima' });
    for (let i = 0; i < 3; i += 1) await makePage(ana, EVERYONE);
    expect((await listPublic({ limit: '2' })).nextSkip).toBe(2);
    const page = { publicId: 'deep', ownerId: ana, tier: 'user', scopeId: ana, slug: 'deep' };
    const rows = Array.from({ length: 25 }, () => page);
    const query = {
      sort: () => query,
      skip: () => query,
      limit: () => query,
      select: () => query,
      lean: async () => rows,
    };
    const find = vi.spyOn(PublishedArtifact, 'find').mockReturnValue(query as never);
    expect((await listPublic({ skip: String(EXPLORE_PUBLIC_SKIP_MAX) })).nextSkip).toBeNull();
    find.mockRestore();
  });
});
