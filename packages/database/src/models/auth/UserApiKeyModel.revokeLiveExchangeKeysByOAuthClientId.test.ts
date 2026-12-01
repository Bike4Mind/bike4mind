import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { ApiKeyStatus } from '@bike4mind/common';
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

const seed = async (overrides: Record<string, unknown> = {}) => {
  seeded += 1;
  const keyPrefix = `b4m_live_xch_${seeded}`;
  const doc = await UserApiKey.collection.insertOne({
    userId: `user-${seeded}`,
    name: 'k',
    keyPrefix,
    status: ApiKeyStatus.ACTIVE,
    metadata: { createdFrom: 'oauth-exchange', oauthClientId: 'spoke-a' },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });
  return { id: doc.insertedId.toString(), keyPrefix };
};

const stamp = { revokedBy: 'admin-1', revokedReason: 'oauth-client-deactivated' };

describe('UserApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId', () => {
  it('disables every live exchange key of the client and stamps the revoke', async () => {
    const active = await seed();
    const limited = await seed({ status: ApiKeyStatus.RATE_LIMITED });

    const count = await userApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId('spoke-a', stamp);

    expect(count).toBe(2);
    const docs = await UserApiKey.find({ _id: { $in: [active.id, limited.id] } }).lean();
    for (const doc of docs) {
      expect(doc.status).toBe(ApiKeyStatus.DISABLED);
      expect(doc.revokedBy).toBe('admin-1');
      expect(doc.revokedReason).toBe('oauth-client-deactivated');
      expect(doc.revokedAt).toBeInstanceOf(Date);
    }
    expect(await userApiKeyRepository.findActiveByKeyPrefix(active.keyPrefix)).toBeNull();
  });

  it("leaves other clients' keys and non-exchange keys tagged with the client alone", async () => {
    const otherClient = await seed({ metadata: { createdFrom: 'oauth-exchange', oauthClientId: 'spoke-b' } });
    const notExchange = await seed({ metadata: { createdFrom: 'web', oauthClientId: 'spoke-a' } });

    expect(await userApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId('spoke-a', stamp)).toBe(0);
    for (const { id } of [otherClient, notExchange]) {
      expect((await UserApiKey.findById(id).lean())?.status).toBe(ApiKeyStatus.ACTIVE);
    }
  });

  it('keeps the first revoke stamp on an already-disabled key', async () => {
    const earlier = new Date('2026-01-01T00:00:00.000Z');
    const revoked = await seed({ status: ApiKeyStatus.DISABLED, revokedAt: earlier, revokedBy: 'user-x' });

    expect(await userApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId('spoke-a', stamp)).toBe(0);
    const doc = await UserApiKey.findById(revoked.id).lean();
    expect(doc?.revokedBy).toBe('user-x');
    expect(doc?.revokedAt).toEqual(earlier);
  });
});
