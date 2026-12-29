import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { Logger } from '@bike4mind/observability';
import { Organization, PublishedArtifact } from '@bike4mind/database';

const mocks = vi.hoisted(() => {
  const refund = vi.fn(async () => undefined);
  return {
    refund,
    consume: vi.fn(async () => ({ refund })),
    assertOutbound: vi.fn(async () => undefined),
    open: vi.fn(async () => false),
    record: vi.fn(async () => undefined),
  };
});
vi.mock('./exploreAccess', () => ({ isExplorePublicOpen: mocks.open }));
vi.mock('./publishRateLimit', () => ({ consumePublishAction: mocks.consume }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: mocks.assertOutbound }));
vi.mock('@bike4mind/server-utils/services/publish/exploreListingLog', () => ({
  recordExploreListingChange: mocks.record,
}));

import { addPagesToExplore, countAddablePages, listAddablePages } from './exploreMyPages';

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

const OWNER = 'owner-1';
const user = { id: OWNER } as Parameters<typeof addPagesToExplore>[0];
const makePage = (slug: string, over: Record<string, unknown> = {}) =>
  PublishedArtifact.create({
    publicId: slug,
    tier: 'user',
    scopeId: OWNER,
    slug,
    title: slug,
    ownerId: OWNER,
    visibility: 'public',
    listedInExplore: false,
    publishedAt: new Date('2026-12-01'),
    source: { kind: 'bundle' },
    ...over,
  });
const listedSlugs = async () =>
  (await PublishedArtifact.find({ listedInExplore: true }).select('slug').lean()).map(page => page.slug).sort();

const INELIGIBLE = {
  private: { visibility: 'private' },
  'org-visible': { visibility: 'organization' },
  passphrase: { accessGate: { kind: 'passphrase', passphraseHash: 'x' } },
  'taken-down': { moderationStatus: 'taken_down' },
  deleted: { deletedAt: new Date() },
  official: { publishedAs: 'organization', tier: 'organization', scopeId: 'org-1' },
  'someone-else': { ownerId: 'owner-2', scopeId: 'owner-2' },
};

async function seed() {
  await makePage('older', { publishedAt: new Date('2026-11-01'), viewCount: 7 });
  await makePage('newer', { publishedAt: new Date('2026-12-18') });
  await makePage('listed', { listedInExplore: true });
  for (const [slug, over] of Object.entries(INELIGIBLE)) await makePage(slug, over);
}

describe('the pages an owner could add (real database)', () => {
  it("are the caller's own public, ungated, unlisted pages, newest first", async () => {
    await seed();
    const { pages, audience } = await listAddablePages(OWNER);
    expect(pages.map(page => page.publicId)).toEqual(['newer', 'older']);
    expect(pages[1]).toMatchObject({ title: 'older', viewCount: 7, publishedAt: '2026-11-01T00:00:00.000Z' });
    expect(audience).toBe('members');
    expect(await countAddablePages(OWNER)).toBe(2);
  });

  it("leave out a page in an organization's space once its owner has left", async () => {
    const joined = await Organization.create({ name: 'Joined', userId: OWNER, seats: 5 });
    const left = await Organization.create({ name: 'Left', userId: 'owner-2', seats: 5 });
    await makePage('in-joined', { tier: 'organization', scopeId: String(joined._id) });
    await makePage('in-left', { tier: 'organization', scopeId: String(left._id) });
    expect((await listAddablePages(OWNER)).pages.map(page => page.publicId)).toEqual(['in-joined']);
    expect(await countAddablePages(OWNER)).toBe(1);
    expect(await addPagesToExplore(user, { publicIds: ['in-joined', 'in-left'], audience: 'members' })).toBe(1);
    expect(await listedSlugs()).toEqual(['in-joined']);
  });

  it('state who would see them while Explore is open to visitors', async () => {
    mocks.open.mockResolvedValueOnce(true);
    expect(await listAddablePages(OWNER)).toEqual({ pages: [], audience: 'everyone' });
  });
});

describe('addPagesToExplore (real database)', () => {
  it('adds only the picked pages, for the audience stated, on one publish action', async () => {
    await seed();
    await makePage('third');
    expect(await addPagesToExplore(user, { publicIds: ['newer', 'older'], audience: 'members' })).toBe(2);
    expect(await listedSlugs()).toEqual(['listed', 'newer', 'older']);
    expect((await PublishedArtifact.findOne({ slug: 'newer' }).lean())?.exploreAudience).toBe('members');
    expect(mocks.assertOutbound).toHaveBeenCalledOnce();
    expect(mocks.consume).toHaveBeenCalledOnce();
    expect(mocks.refund).not.toHaveBeenCalled();
    expect(mocks.record).toHaveBeenCalledTimes(2);
    expect(mocks.record).toHaveBeenCalledWith({
      publicId: 'newer',
      change: 'added',
      reason: 'owner',
      userId: OWNER,
    });
  });

  it('skips every page that is not eligible and counts only what it added', async () => {
    await seed();
    const publicIds = ['newer', 'listed', 'missing', ...Object.keys(INELIGIBLE)];
    expect(await addPagesToExplore(user, { publicIds, audience: 'members' })).toBe(1);
    expect(await listedSlugs()).toEqual(['listed', 'newer']);
  });

  it('uses no publish action when nothing picked is eligible', async () => {
    await seed();
    expect(await addPagesToExplore(user, { publicIds: ['private', 'someone-else'], audience: 'members' })).toBe(0);
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it.each([
    { stated: 'members', open: true },
    { stated: 'everyone', open: false },
  ] as const)('adds nothing when it said $stated and that has changed', async ({ stated, open }) => {
    await seed();
    mocks.open.mockResolvedValueOnce(open);
    await expect(addPagesToExplore(user, { publicIds: ['newer'], audience: stated })).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { code: 'explore_audience_changed' },
    });
    expect(await listedSlugs()).toEqual(['listed']);
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('adds nothing for an account the trust gate refuses', async () => {
    await seed();
    mocks.assertOutbound.mockRejectedValueOnce(new Error('refused'));
    await expect(addPagesToExplore(user, { publicIds: ['newer'], audience: 'members' })).rejects.toThrow('refused');
    expect(await listedSlugs()).toEqual(['listed']);
  });

  it('re-checks each page in the write, and hands the publish action back when none are left', async () => {
    await makePage('newer');
    mocks.consume.mockImplementationOnce(async () => {
      await PublishedArtifact.updateMany({}, { $set: { visibility: 'private' } });
      return { refund: mocks.refund };
    });
    expect(await addPagesToExplore(user, { publicIds: ['newer'], audience: 'members' })).toBe(0);
    expect(await listedSlugs()).toEqual([]);
    expect(mocks.refund).toHaveBeenCalledOnce();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  describe('when a write fails', () => {
    const failWrite = (failsOn: (call: number) => boolean) => {
      const real = PublishedArtifact.updateOne.bind(PublishedArtifact);
      let calls = 0;
      return vi.spyOn(PublishedArtifact, 'updateOne').mockImplementation(((...args: Parameters<typeof real>) => {
        calls += 1;
        if (failsOn(calls)) throw new Error('write failed');
        return real(...args);
      }) as typeof PublishedArtifact.updateOne);
    };

    it('reports the failure and hands the publish action back when nothing was added', async () => {
      await seed();
      const write = failWrite(() => true);
      await expect(addPagesToExplore(user, { publicIds: ['newer'], audience: 'members' })).rejects.toThrow(
        'write failed'
      );
      expect(mocks.refund).toHaveBeenCalledOnce();
      write.mockRestore();
    });

    it('counts what was added, logs the failure and starts no further batch', async () => {
      const publicIds = Array.from({ length: 12 }, (_, index) => `page-${index}`);
      for (const slug of publicIds) await makePage(slug);
      const logged = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
      const write = failWrite(call => call === 3);
      expect(await addPagesToExplore(user, { publicIds, audience: 'members' })).toBe(9);
      expect(await listedSlugs()).toHaveLength(9);
      expect(logged).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ added: 9, picked: 12 }));
      expect(mocks.refund).not.toHaveBeenCalled();
      write.mockRestore();
      logged.mockRestore();
    });
  });
});
