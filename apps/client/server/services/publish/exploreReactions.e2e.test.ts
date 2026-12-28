import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { PublishedArtifact, PublishedArtifactReaction } from '@bike4mind/database';
import { addExploreReaction, removeExploreReaction } from './exploreReactions';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: MongoMemoryServer;
beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
  await PublishedArtifactReaction.syncIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
  await PublishedArtifactReaction.syncIndexes();
});

async function makeUser(fields: Record<string, unknown> = {}): Promise<string> {
  const _id = new Types.ObjectId();
  await mongoose.connection.collection('users').insertOne({ _id, name: 'U', ...fields });
  return _id.toHexString();
}

async function makePage(ownerId: string, over: Record<string, unknown> = {}) {
  await PublishedArtifact.create({
    publicId: 'pub1',
    tier: 'user',
    scopeId: ownerId,
    slug: 'page',
    title: 'T',
    ownerId,
    visibility: 'public',
    listedInExplore: true,
    source: { kind: 'bundle' },
    ...over,
  });
}

const ZERO = { hot: 0, useful: 0, beautiful: 0, mindblown: 0 };
const counts = async () => (await PublishedArtifact.findOne({ publicId: 'pub1' }).lean())!.reactionCounts;

describe('Explore reactions (real database)', () => {
  it('adds a reaction once, however often it is given, and answers the totals and my reactions', async () => {
    const owner = await makeUser();
    const viewer = await makeUser();
    await makePage(owner);

    await addExploreReaction({ teamId: null, publicId: 'pub1', userId: viewer, type: 'useful' });
    const again = await addExploreReaction({ teamId: null, publicId: 'pub1', userId: viewer, type: 'useful' });
    const second = await addExploreReaction({ teamId: null, publicId: 'pub1', userId: viewer, type: 'hot' });

    expect(again).toEqual({ status: 'ok', reactionCounts: { ...ZERO, useful: 1 }, myReactions: ['useful'] });
    expect(second).toEqual({
      status: 'ok',
      reactionCounts: { ...ZERO, useful: 1, hot: 1 },
      myReactions: ['hot', 'useful'],
    });
    expect(await PublishedArtifactReaction.countDocuments()).toBe(2);
  });

  it('keeps each viewer apart', async () => {
    const owner = await makeUser();
    const ana = await makeUser();
    const bo = await makeUser();
    await makePage(owner);

    await addExploreReaction({ teamId: null, publicId: 'pub1', userId: ana, type: 'hot' });
    const result = await addExploreReaction({ teamId: null, publicId: 'pub1', userId: bo, type: 'hot' });

    expect(result).toMatchObject({ reactionCounts: { hot: 2 }, myReactions: ['hot'] });
  });

  it('refuses the owner', async () => {
    const owner = await makeUser();
    await makePage(owner);

    expect(await addExploreReaction({ teamId: null, publicId: 'pub1', userId: owner, type: 'hot' })).toEqual({
      status: 'own_page',
    });
    expect(await PublishedArtifactReaction.countDocuments()).toBe(0);
  });

  it.each([
    ['not listed', { listedInExplore: false }],
    ['private', { visibility: 'private' }],
    ['gated', { accessGate: { kind: 'passphrase', hash: 'x' } }],
    ['deleted', { deletedAt: new Date() }],
    ['taken down', { moderationStatus: 'taken_down' }],
  ])('does not find a page that is %s', async (_label, over) => {
    const owner = await makeUser();
    const viewer = await makeUser();
    await makePage(owner, over);

    expect(await addExploreReaction({ teamId: null, publicId: 'pub1', userId: viewer, type: 'hot' })).toEqual({
      status: 'not_found',
    });
    expect(await PublishedArtifactReaction.countDocuments()).toBe(0);
  });

  it('does not find a page whose owner is banned', async () => {
    const owner = await makeUser({ isBanned: true });
    const viewer = await makeUser();
    await makePage(owner);

    expect(await addExploreReaction({ teamId: null, publicId: 'pub1', userId: viewer, type: 'hot' })).toEqual({
      status: 'not_found',
    });
  });

  it('takes a reaction back once, never below zero, even after the page is unlisted', async () => {
    const owner = await makeUser();
    const viewer = await makeUser();
    await makePage(owner);
    await addExploreReaction({ teamId: null, publicId: 'pub1', userId: viewer, type: 'beautiful' });
    await PublishedArtifact.updateOne({ publicId: 'pub1' }, { listedInExplore: false });

    const removed = await removeExploreReaction({ publicId: 'pub1', userId: viewer, type: 'beautiful' });
    const again = await removeExploreReaction({ publicId: 'pub1', userId: viewer, type: 'beautiful' });

    expect(removed).toEqual({ status: 'ok', reactionCounts: ZERO, myReactions: [] });
    expect(again).toEqual(removed);

    await PublishedArtifactReaction.create({ publicId: 'pub1', userId: viewer, type: 'hot' });
    await removeExploreReaction({ publicId: 'pub1', userId: viewer, type: 'hot' });
    // Stored totals hold only the types a page has had; readers fill in the rest as zero.
    expect(await counts()).toEqual({ beautiful: 0, hot: 0 });
  });

  it('does not change updatedAt', async () => {
    const owner = await makeUser();
    const viewer = await makeUser();
    await makePage(owner);
    const before = (await PublishedArtifact.findOne({ publicId: 'pub1' }).lean())!.updatedAt;

    await addExploreReaction({ teamId: null, publicId: 'pub1', userId: viewer, type: 'hot' });
    await removeExploreReaction({ publicId: 'pub1', userId: viewer, type: 'hot' });

    expect((await PublishedArtifact.findOne({ publicId: 'pub1' }).lean())!.updatedAt).toEqual(before);
  });
});
