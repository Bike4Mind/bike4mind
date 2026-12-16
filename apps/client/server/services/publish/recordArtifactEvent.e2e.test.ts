import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { PUBLISHED_SEARCH_TERMS_CAP, utcDayKey } from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { recordArtifactEvent, recordPageView } from './recordArtifactEvent';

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
  vi.useRealTimers();
  await mongoose.connection.dropDatabase();
});

const publish = (publicId = 'pub-1', over: Record<string, unknown> = {}) =>
  PublishedArtifact.create({
    publicId,
    tier: 'user',
    scopeId: 'owner',
    slug: `s-${publicId}`,
    title: 'Map',
    ownerId: 'owner',
    visibility: 'public',
    source: { kind: 'reply', sessionId: 's1', messageId: 'm1' },
    renderedBody: 'body',
    storageKeyPrefix: '',
    manifest: [],
    ...over,
  });

type Counts = { saveImageCount?: number; searchCount?: number; searchTerms?: Array<{ term: string; count: number }> };
const counts = async (publicId = 'pub-1') =>
  (await PublishedArtifact.findOne({ publicId }).select('+searchTerms saveImageCount searchCount').lean<Counts>())!;

describe('recordArtifactEvent (real database)', () => {
  it('counts image saves', async () => {
    await publish();
    await recordArtifactEvent('pub-1', 'save_image');
    await recordArtifactEvent('pub-1', 'save_image');
    expect((await counts()).saveImageCount).toBe(2);
  });

  it('aggregates repeated terms into one entry per term', async () => {
    await publish();
    await recordArtifactEvent('pub-1', 'search', 'oakland, ca');
    await recordArtifactEvent('pub-1', 'search', 'oakland, ca');
    await recordArtifactEvent('pub-1', 'search', 'berkeley');
    const c = await counts();
    expect(c.searchCount).toBe(3);
    expect(c.searchTerms).toEqual([
      { term: 'oakland, ca', count: 2 },
      { term: 'berkeley', count: 1 },
    ]);
  });

  it('stops storing new terms at the cap but keeps counting searches', async () => {
    const full = Array.from({ length: PUBLISHED_SEARCH_TERMS_CAP }, (_, i) => ({ term: `t${i}`, count: 1 }));
    await publish('pub-1', { searchTerms: full, searchCount: PUBLISHED_SEARCH_TERMS_CAP });

    await recordArtifactEvent('pub-1', 'search', 'new place');
    await recordArtifactEvent('pub-1', 'search', 't5');

    const c = await counts();
    expect(c.searchCount).toBe(PUBLISHED_SEARCH_TERMS_CAP + 2);
    expect(c.searchTerms).toHaveLength(PUBLISHED_SEARCH_TERMS_CAP);
    expect(c.searchTerms?.find(t => t.term === 'new place')).toBeUndefined();
    expect(c.searchTerms?.find(t => t.term === 't5')?.count).toBe(2);
  });

  it('never duplicates a term under concurrent first searches', async () => {
    await publish();
    await Promise.all(Array.from({ length: 8 }, () => recordArtifactEvent('pub-1', 'search', 'oakland')));
    const c = await counts();
    expect(c.searchCount).toBe(8);
    expect(c.searchTerms).toEqual([{ term: 'oakland', count: 8 }]);
  });

  it('leaves a deleted page untouched', async () => {
    await publish('pub-1', { deletedAt: new Date() });
    await recordArtifactEvent('pub-1', 'save_image');
    await recordArtifactEvent('pub-1', 'search', 'oakland');
    const c = await counts();
    expect(c.saveImageCount ?? 0).toBe(0);
    expect(c.searchCount ?? 0).toBe(0);
  });

  it('keeps search terms off a default read', async () => {
    await publish();
    await recordArtifactEvent('pub-1', 'search', 'oakland');
    const plain = await PublishedArtifact.findOne({ publicId: 'pub-1' }).lean<Counts>();
    expect(plain?.searchTerms).toBeUndefined();
    expect(plain?.searchCount).toBe(1);
  });

  it('counts a reported page view on viewCount only', async () => {
    await publish();
    await recordPageView('pub-1');
    await recordPageView('pub-1');
    const doc = await PublishedArtifact.findOne({ publicId: 'pub-1' })
      .select('viewCount saveImageCount searchCount')
      .lean<Counts & { viewCount?: number }>();
    expect(doc?.viewCount).toBe(2);
    expect(doc?.saveImageCount ?? 0).toBe(0);
    expect(doc?.searchCount ?? 0).toBe(0);
  });

  it("stamps lastViewedAt and today's dailyViews bucket on a page view", async () => {
    // Pin to midday UTC so a run that crosses midnight cannot move the expected day keys.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${new Date().toISOString().slice(0, 10)}T12:00:00Z`));
    await publish();
    await recordPageView('pub-1');
    await recordPageView('pub-1');
    const doc = await PublishedArtifact.findOne({ publicId: 'pub-1' })
      .select('lastViewedAt dailyViews')
      .lean<{ lastViewedAt?: Date; dailyViews?: { day: string; count: number }[] }>();
    expect(doc?.lastViewedAt).toBeInstanceOf(Date);
    expect(doc?.dailyViews).toEqual([{ day: utcDayKey(new Date()), count: 2 }]);
  });
});
