import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { ApiKeyScope, ApiKeyStatus } from '@bike4mind/common';
import { createMongoServer } from '../../__test__/createMongoServer';
import { UserApiKey, userApiKeyRepository } from './UserApiKeyModel';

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
  await UserApiKey.deleteMany({});
});

let seeded = 0;

const seed = async (userId: string, overrides: Record<string, unknown> = {}) => {
  seeded += 1;
  await UserApiKey.collection.insertOne({
    userId,
    name: `key ${seeded}`,
    keyPrefix: `b4m_live_lastused_${seeded}`,
    status: ApiKeyStatus.ACTIVE,
    scopes: [ApiKeyScope.ME_READ],
    metadata: { createdFrom: 'dashboard' },
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    ...overrides,
  });
};

describe('UserApiKeyRepository.lastUsedAtByUserIds', () => {
  it("returns the latest use across a user's keys, revoked and deleted keys included", async () => {
    await seed('owner-1', { lastUsedAt: new Date('2026-12-10T00:00:00Z') });
    await seed('owner-1', { status: ApiKeyStatus.REVOKED, lastUsedAt: new Date('2026-12-12T00:00:00Z') });
    await seed('owner-1', { deletedAt: new Date(), lastUsedAt: new Date('2026-12-11T00:00:00Z') });

    expect(await userApiKeyRepository.lastUsedAtByUserIds(['owner-1'])).toEqual({
      'owner-1': new Date('2026-12-12T00:00:00Z'),
    });
  });

  it('leaves out users whose keys were never used, and users with no keys', async () => {
    await seed('never-used');
    await seed('never-used', { lastUsedAt: null });
    await seed('used', { lastUsedAt: new Date('2026-12-14T00:00:00Z') });
    await seed('not-asked', { lastUsedAt: new Date('2026-12-14T00:00:00Z') });

    expect(await userApiKeyRepository.lastUsedAtByUserIds(['never-used', 'used', 'no-keys'])).toEqual({
      used: new Date('2026-12-14T00:00:00Z'),
    });
  });

  it('reads nothing for no users', async () => {
    expect(await userApiKeyRepository.lastUsedAtByUserIds([])).toEqual({});
  });
});
