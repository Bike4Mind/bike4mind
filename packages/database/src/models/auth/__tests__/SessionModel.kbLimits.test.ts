import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../../__test__/createMongoServer';
import { Session } from '../SessionModel';

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await Session.deleteMany({});
});

const base = () => ({ name: 'n', userId: 'u1', firstCreated: new Date(), lastUpdated: new Date() });

describe('Session knowledge-base limits', () => {
  it('persists kbMaxSearches and kbMaxRetrieves instead of dropping them', async () => {
    const { _id } = await Session.create({ ...base(), kbMaxSearches: 7, kbMaxRetrieves: 5 });
    const read = await Session.findById(_id).lean();
    expect(read?.kbMaxSearches).toBe(7);
    expect(read?.kbMaxRetrieves).toBe(5);
  });

  it('hydrates undefined when never set', async () => {
    const { _id } = await Session.create(base());
    const read = await Session.findById(_id);
    expect(read?.kbMaxSearches).toBeUndefined();
    expect(read?.kbMaxRetrieves).toBeUndefined();
  });

  it('rejects an out-of-bounds value', async () => {
    await expect(Session.create({ ...base(), kbMaxSearches: 11 })).rejects.toThrow();
    await expect(Session.create({ ...base(), kbMaxRetrieves: 0 })).rejects.toThrow();
  });
});
