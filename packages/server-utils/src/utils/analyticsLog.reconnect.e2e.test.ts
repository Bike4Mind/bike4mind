import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { CounterLog, User, UserActivityCounter } from '@bike4mind/database';
import { UserApiKeyEvents } from '@bike4mind/common';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { logEvent } from './analyticsLog';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let database: MongoMemoryReplSet;
let uri: string;
const replacedClients: Array<ReturnType<typeof mongoose.connection.getClient>> = [];
const userId = new mongoose.Types.ObjectId();
const id = String(userId);

const keyUsed = () =>
  ({
    userId: id,
    type: UserApiKeyEvents.USED,
    metadata: {
      keyId: 'key-1',
      keyPrefix: 'hash',
      endpoint: '/mcp',
      method: 'POST',
      responseTime: 5,
      statusCode: 200,
    },
  }) as const;

beforeAll(async () => {
  database = await createMongoReplSet();
  uri = database.getUri();
  await mongoose.connect(uri, { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await Promise.all(replacedClients.map(client => client.close()));
  await database?.stop();
});
beforeEach(async () => {
  await User.collection.deleteMany({});
  await CounterLog.collection.deleteMany({});
  await UserActivityCounter.collection.deleteMany({});
  await User.collection.insertOne({ _id: userId, username: 'key-owner', email: 'key-owner@example.test' });
});
afterEach(() => vi.restoreAllMocks());

/**
 * What connectDB does when the driver has flipped the connection to `disconnected` (it skips
 * mongoose.connect only at readyState 1): mongoose builds a new MongoClient and the old one lives on.
 */
async function replaceClient() {
  const previous = mongoose.connection.getClient();
  // The driver's topology listener assigns readyState itself; mongoose types it read-only.
  (mongoose.connection as { readyState: number }).readyState = 0;
  await mongoose.connect(uri, { autoIndex: false });
  expect(mongoose.connection.getClient()).not.toBe(previous);
  replacedClients.push(previous);
}

/** Holds the event's first write until released, so the connection can be replaced after its session exists. */
function holdFirstWrite() {
  const original = User.updateOne.bind(User);
  let reached!: () => void;
  let release!: () => void;
  const atWrite = new Promise<void>(resolve => (reached = resolve));
  const gate = new Promise<void>(resolve => (release = resolve));
  vi.spyOn(User, 'updateOne').mockImplementationOnce(((...args: Parameters<typeof original>) => {
    reached();
    return gate.then(() => original(...args));
  }) as never);
  return { atWrite, release };
}

describe('logEvent when the connection is replaced mid-write', () => {
  it('records the event with no reconnect', async () => {
    await logEvent(keyUsed());
    expect(await CounterLog.countDocuments({ userId: id })).toBe(1);
  });

  it('still records the event when its session was started on the replaced client', async () => {
    const hold = holdFirstWrite();
    const pending = logEvent(keyUsed());
    await hold.atWrite;
    await replaceClient();
    hold.release();

    await expect(pending).resolves.toBeUndefined();
    expect(await CounterLog.countDocuments({ userId: id })).toBe(1);
    expect(await UserActivityCounter.findOne({ userId: id }).lean()).toMatchObject({ count: 1 });
  });
});
