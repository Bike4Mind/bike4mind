import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { CounterLog, User } from '@bike4mind/database';
import { UserApiKeyEvents } from '@bike4mind/common';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { logEvent } from './analyticsLog';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const POOL_SIZE = 2;
let database: MongoMemoryReplSet;
const userIds = Array.from({ length: POOL_SIZE }, () => new mongoose.Types.ObjectId());

const keyUsed = (userId: string) =>
  ({
    userId,
    type: UserApiKeyEvents.USED,
    metadata: { keyId: 'key-1', keyPrefix: 'hash', endpoint: '/mcp', method: 'POST', responseTime: 5, statusCode: 200 },
  }) as const;

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false, maxPoolSize: POOL_SIZE });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
beforeEach(async () => {
  await User.collection.deleteMany({});
  await CounterLog.collection.deleteMany({});
  await User.collection.insertMany(
    userIds.map((_id, index) => ({
      _id,
      username: `user-${index}`,
      email: `user-${index}@example.test`,
      currentCredits: 100,
    }))
  );
});
afterEach(() => vi.restoreAllMocks());

describe('logEvent beside credit writes', () => {
  // A plain write that conflicts with an open transaction waits on the server while holding its pooled
  // connection. Once such writes hold the whole pool, the transactions they wait for cannot commit.
  it('lets a credit write for every pooled connection finish while the event transactions are open', async () => {
    const insert = CounterLog.collection.insertOne.bind(CounterLog.collection);
    const gate = Promise.withResolvers<void>();
    let open = 0;
    vi.spyOn(CounterLog.collection, 'insertOne').mockImplementation(async (...args) => {
      const result = await insert(...args);
      open += 1;
      await gate.promise;
      return result;
    });

    const events = Promise.allSettled(userIds.map(_id => logEvent(keyUsed(String(_id)))));
    try {
      await vi.waitFor(() => expect(open).toBe(POOL_SIZE), { timeout: 10_000 });
      // Bounded by the server, so a regression fails here instead of holding the pool for a minute.
      const charges = await Promise.allSettled(
        userIds.map(_id => User.collection.updateOne({ _id }, { $inc: { currentCredits: -1 } }, { maxTimeMS: 3000 }))
      );
      expect(charges.map(({ status }) => status)).toEqual(userIds.map(() => 'fulfilled'));
    } finally {
      gate.resolve();
      await events;
    }

    expect((await events).map(({ status }) => status)).toEqual(userIds.map(() => 'fulfilled'));
    expect(await CounterLog.countDocuments()).toBe(POOL_SIZE);
    expect(await User.countDocuments({ currentCredits: 99 })).toBe(POOL_SIZE);
  });
});
