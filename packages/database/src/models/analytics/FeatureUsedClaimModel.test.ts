import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { claimFeatureUsed, FEATURE_USED_CLAIM_TTL_SECONDS, FeatureUsedClaim } from './FeatureUsedClaimModel';

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
  await FeatureUsedClaim.createIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await FeatureUsedClaim.deleteMany({});
});

describe('claimFeatureUsed', () => {
  it('grants an event id once and keeps the first claim time', async () => {
    const first = new Date('2026-06-01T10:00:00.000Z');
    expect(await claimFeatureUsed('event-1', first)).toBe(true);
    expect(await claimFeatureUsed('event-1', new Date('2026-06-01T11:00:00.000Z'))).toBe(false);
    expect(await FeatureUsedClaim.find().lean()).toEqual([{ _id: 'event-1', createdAt: first }]);
  });

  it('grants different event ids separately', async () => {
    expect(await claimFeatureUsed('event-1')).toBe(true);
    expect(await claimFeatureUsed('event-2')).toBe(true);
  });

  it('grants one of several concurrent claims', async () => {
    const granted = await Promise.all(Array.from({ length: 10 }, () => claimFeatureUsed('event-1')));
    expect(granted.filter(Boolean)).toHaveLength(1);
  });

  it('expires claims through a TTL index', async () => {
    const indexes = await FeatureUsedClaim.collection.indexes();
    expect(indexes.find(index => index.key.createdAt === 1)?.expireAfterSeconds).toBe(FEATURE_USED_CLAIM_TTL_SECONDS);
  });
});
