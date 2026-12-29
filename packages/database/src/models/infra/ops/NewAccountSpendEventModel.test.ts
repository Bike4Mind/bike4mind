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
  pending: { page: { key: 'burst:1', at, leaseUntil: at } },
  warn: {
    key: 'credits:1',
    at,
    reported: [{ userId: 'a', main: true, usd: 3.5, credits: 0, last: { basis: 'usd-5min', amount: 3.5, at } }],
    unseenUsd: 0.1,
  },
};

describe('newAccountSpendEventRepository', () => {
  it('returns null before the first event', async () => {
    expect(await repository.load()).toBeNull();
  });

  it('round-trips an event, leaving absent alerts absent', async () => {
    expect(await repository.save(null, { ...event, page: undefined })).toBe(true);
    const stored = await repository.load();
    expect(stored?.revision).toBe(1);
    expect(stored?.event).toEqual({ ...event, page: undefined, resolvedKey: undefined });
  });

  it('round-trips a page recovery that is still owed, on create and on replace', async () => {
    await repository.save(null, { ...event, pageUnresolved: true });
    expect((await repository.load())?.event.pageUnresolved).toBe(true);
    await repository.save(1, { ...event, pageUnresolved: true });
    expect((await repository.load())?.event.pageUnresolved).toBe(true);
    await repository.save(2, { ...event, pageUnresolved: undefined });
    expect((await repository.load())?.event.pageUnresolved).toBeUndefined();
  });

  it('drops a settled claim on the next write', async () => {
    await repository.save(null, event);
    expect(await repository.save(1, { ...event, pending: {} })).toBe(true);
    expect(await repository.load()).toMatchObject({ revision: 2, event: { pending: {} } });
    expect((await repository.load())?.event.pending.page).toBeUndefined();
  });

  it('refuses a write based on an older read', async () => {
    expect(await repository.save(null, event)).toBe(true);
    expect(await repository.save(null, event)).toBe(false);
    expect(await repository.save(1, { ...event, resolvedKey: 'burst:2' })).toBe(true);
    expect(await repository.save(1, event)).toBe(false);
    expect((await repository.load())?.event.resolvedKey).toBe('burst:2');
  });

  it('lets exactly one of several simultaneous writers win', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => repository.save(null, event)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
