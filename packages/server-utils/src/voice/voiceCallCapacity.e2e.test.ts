import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import type { IUserDocument } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { admitVoiceCall, claimVoiceCallSlot, releaseVoiceCallSlot } from './voiceCallCapacity';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// Starts racing on separate Lambda instances all land on the shared cache semaphore; this runs them
// against a real mongod, where only the store's atomic update can keep the count at the cap.

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await mongoose.connection.db?.dropDatabase();
});

const admittedCount = (claims: { admitted: boolean }[]) => claims.filter(claim => claim.admitted).length;

describe('claimVoiceCallSlot against the real cache store', () => {
  it('admits exactly the cap when more callers start at once than there are slots', async () => {
    const limits = { maxConcurrentCalls: 3, freeMaxConcurrentCalls: 3 };
    const claims = await Promise.all(
      Array.from({ length: 12 }, (_, i) => claimVoiceCallSlot(cacheRepository, `caller-${i}`, limits, false))
    );
    expect(admittedCount(claims)).toBe(3);
  });

  it('two callers racing for the last slot: one gets it', async () => {
    const limits = { maxConcurrentCalls: 2, freeMaxConcurrentCalls: 2 };
    expect((await claimVoiceCallSlot(cacheRepository, 'first', limits, false)).admitted).toBe(true);
    const claims = await Promise.all([
      claimVoiceCallSlot(cacheRepository, 'racer-a', limits, false),
      claimVoiceCallSlot(cacheRepository, 'racer-b', limits, false),
    ]);
    expect(admittedCount(claims)).toBe(1);
  });

  it('holds the free share under a burst of free callers, leaving the reserve for paid ones', async () => {
    const limits = { maxConcurrentCalls: 4, freeMaxConcurrentCalls: 2 };
    const free = await Promise.all(
      Array.from({ length: 8 }, (_, i) => claimVoiceCallSlot(cacheRepository, `free-${i}`, limits, true))
    );
    expect(admittedCount(free)).toBe(2);
    const paid = await Promise.all(
      Array.from({ length: 4 }, (_, i) => claimVoiceCallSlot(cacheRepository, `paid-${i}`, limits, false))
    );
    expect(admittedCount(paid)).toBe(2);
  });

  it('keeps each call on its own lease: ending one of two simultaneous calls leaves the other its slot', async () => {
    const logger = { warn: vi.fn() } as unknown as Logger;
    const caller = { id: 'same-account' } as IUserDocument;
    const limits = { maxConcurrentCalls: 2, freeMaxConcurrentCalls: 2 };
    const args = { user: caller, limits, store: cacheRepository, logger, route: 'v2' as const };
    const [first, second] = await Promise.all([admitVoiceCall(args), admitVoiceCall(args)]);
    expect(first.slotId).not.toBe(second.slotId);

    await releaseVoiceCallSlot(cacheRepository, first.slotId!, logger);
    // One slot is free again, and the second call still holds the other.
    expect((await claimVoiceCallSlot(cacheRepository, 'next', limits, false)).admitted).toBe(true);
    expect((await claimVoiceCallSlot(cacheRepository, 'one-too-many', limits, false)).admitted).toBe(false);
  });
});
