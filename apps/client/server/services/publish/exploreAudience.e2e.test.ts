import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { PublishedArtifact } from '@bike4mind/database';

const mocks = vi.hoisted(() => {
  const refund = vi.fn(async () => undefined);
  return {
    refund,
    consume: vi.fn(async () => ({ refund })),
    assertOutbound: vi.fn(async () => undefined),
    open: vi.fn(async () => true),
  };
});
vi.mock('./exploreAccess', () => ({ isExplorePublicOpen: mocks.open }));
vi.mock('./publishRateLimit', () => ({ consumePublishAction: mocks.consume }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: mocks.assertOutbound }));

import { countMembersOnlyPages, showOwnPagesToEveryone } from './exploreAudience';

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
const user = { id: OWNER } as Parameters<typeof showOwnPagesToEveryone>[0];
const makePage = (slug: string, over: Record<string, unknown> = {}) =>
  PublishedArtifact.create({
    publicId: slug,
    tier: 'user',
    scopeId: OWNER,
    slug,
    title: slug,
    ownerId: OWNER,
    visibility: 'public',
    listedInExplore: true,
    source: { kind: 'bundle' },
    ...over,
  });
const everyoneSlugs = async () =>
  (await PublishedArtifact.find({ exploreAudience: 'everyone' }).select('slug').lean()).map(page => page.slug).sort();

async function seed() {
  await makePage('old');
  await makePage('members', { exploreAudience: 'members' });
  await makePage('already', { exploreAudience: 'everyone' });
  await makePage('unlisted', { listedInExplore: false });
  await makePage('private', { visibility: 'private' });
  await makePage('gated', { accessGate: { kind: 'passphrase', passphraseHash: 'x' } });
  await makePage('taken-down', { moderationStatus: 'taken_down' });
  await makePage('someone-else', { ownerId: 'owner-2', scopeId: 'owner-2' });
}

describe('showOwnPagesToEveryone (real database)', () => {
  it("widens only the caller's own pages that are in Explore, and says how many", async () => {
    await seed();
    expect(await showOwnPagesToEveryone(user)).toBe(2);
    expect(await everyoneSlugs()).toEqual(['already', 'members', 'old']);
    expect(mocks.assertOutbound).toHaveBeenCalledOnce();
    expect(mocks.consume).toHaveBeenCalledOnce();
    expect(mocks.refund).not.toHaveBeenCalled();

    expect(await showOwnPagesToEveryone(user)).toBe(0);
    expect(mocks.consume).toHaveBeenCalledOnce();
  });

  it('changes nothing for an account the trust gate refuses', async () => {
    await seed();
    mocks.assertOutbound.mockRejectedValueOnce(new Error('refused'));
    await expect(showOwnPagesToEveryone(user)).rejects.toThrow('refused');
    expect(await everyoneSlugs()).toEqual(['already']);
  });

  it('hands the publish action back when the pages left Explore before the write', async () => {
    await makePage('old');
    mocks.assertOutbound.mockImplementationOnce(async () => {
      await PublishedArtifact.updateMany({}, { $set: { listedInExplore: false } });
      return undefined;
    });
    expect(await showOwnPagesToEveryone(user)).toBe(0);
    expect(mocks.refund).toHaveBeenCalledOnce();
    expect(await everyoneSlugs()).toEqual([]);
  });
});

describe('countMembersOnlyPages (real database)', () => {
  it("counts the caller's listed pages that are not for everyone, and nothing while Explore is closed to visitors", async () => {
    await seed();
    expect(await countMembersOnlyPages(OWNER)).toBe(2);
    mocks.open.mockResolvedValueOnce(false);
    expect(await countMembersOnlyPages(OWNER)).toBe(0);
  });
});
