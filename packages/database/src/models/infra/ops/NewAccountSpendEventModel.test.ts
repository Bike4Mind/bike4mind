import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../../__test__/createMongoServer';
import {
  NewAccountSpendEventModel,
  newAccountSpendEventRepository as repository,
  type NewAccountSpendEvent,
} from './NewAccountSpendEventModel';

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
afterEach(() => NewAccountSpendEventModel.deleteMany({}));

const at = new Date('2026-03-10T10:00:00.000Z');
const event: NewAccountSpendEvent = {
  startedAt: at,
  signals: { burst: { state: 'red', at }, credits: { state: 'clear', at } },
  page: { key: 'burst:1', at, status: 'pending', leaseUntil: at },
  accountIds: ['a', 'b'],
};

describe('newAccountSpendEventRepository', () => {
  it('returns null before the first event', async () => {
    expect(await repository.load()).toBeNull();
  });

  it('round-trips an event, leaving absent alerts absent', async () => {
    expect(await repository.save(null, { ...event, warn: undefined })).toBe(true);
    const stored = await repository.load();
    expect(stored?.revision).toBe(1);
    expect(stored?.event).toEqual({ ...event, warn: undefined, resolvedKey: undefined });
  });

  it('drops a released alert on the next write', async () => {
    await repository.save(null, event);
    expect(await repository.save(1, { ...event, page: undefined })).toBe(true);
    const stored = await repository.load();
    expect(stored).toMatchObject({ revision: 2 });
    expect(stored?.event.page).toBeUndefined();
  });

  it('refuses a write based on an older read', async () => {
    expect(await repository.save(null, event)).toBe(true);
    expect(await repository.save(null, event)).toBe(false);
    expect(await repository.save(1, { ...event, accountIds: ['c'] })).toBe(true);
    expect(await repository.save(1, event)).toBe(false);
    expect((await repository.load())?.event.accountIds).toEqual(['c']);
  });

  it('lets exactly one of several simultaneous writers win', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => repository.save(null, event)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
