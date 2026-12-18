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

const stamp = { revokedBy: 'admin-1', revokedReason: 'OAuth client deactivated' };

describe('UserApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId', () => {
  it('disables every live exchange key of the client and stamps the revoke', async () => {
    const active = await seed();
    const limited = await seed({ status: ApiKeyStatus.RATE_LIMITED });

    const { revokedCount: count, keyIds } = await userApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId(
      'spoke-a',
      stamp
    );

    expect(count).toBe(2);
    expect([...keyIds].sort()).toEqual([active.id, limited.id].sort());
    const docs = await UserApiKey.find({ _id: { $in: [active.id, limited.id] } }).lean();
    for (const doc of docs) {
      expect(doc.status).toBe(ApiKeyStatus.DISABLED);
      expect(doc.revokedBy).toBe('admin-1');
      expect(doc.revokedReason).toBe('OAuth client deactivated');
      expect(doc.revokedAt).toBeInstanceOf(Date);
    }
    expect(await userApiKeyRepository.findActiveByKeyPrefix(active.keyPrefix)).toBeNull();
  });

  it("leaves other clients' keys and non-exchange keys tagged with the client alone", async () => {
    const otherClient = await seed({ metadata: { createdFrom: 'oauth-exchange', oauthClientId: 'spoke-b' } });
    const notExchange = await seed({ metadata: { createdFrom: 'web', oauthClientId: 'spoke-a' } });

    expect(await userApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId('spoke-a', stamp)).toEqual({
      revokedCount: 0,
      keyIds: [],
    });
    for (const { id } of [otherClient, notExchange]) {
      expect((await UserApiKey.findById(id).lean())?.status).toBe(ApiKeyStatus.ACTIVE);
    }
  });

  it('keeps the first revoke stamp on an already-disabled key', async () => {
    const earlier = new Date('2026-01-01T00:00:00.000Z');
    const revoked = await seed({ status: ApiKeyStatus.DISABLED, revokedAt: earlier, revokedBy: 'user-x' });

    expect(await userApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId('spoke-a', stamp)).toEqual({
      revokedCount: 0,
      keyIds: [],
    });
    const doc = await UserApiKey.findById(revoked.id).lean();
    expect(doc?.revokedBy).toBe('user-x');
    expect(doc?.revokedAt).toEqual(earlier);
  });

  it('strips the bulk-suspend batch id from already-disabled keys so that undo restores nothing', async () => {
    const suspended = await seed({
      status: ApiKeyStatus.DISABLED,
      revokedAt: new Date('2026-01-01T00:00:00.000Z'),
      revokedBy: 'admin-0',
      revokedBatchId: 'batch-1',
    });

    const result = await userApiKeyRepository.revokeLiveExchangeKeysByOAuthClientId('spoke-a', stamp);

    expect(result).toEqual({ revokedCount: 0, keyIds: [] });
    const doc = await UserApiKey.findById(suspended.id).lean();
    expect(doc?.revokedBatchId).toBeUndefined();
    const userId = doc!.userId as string;
    expect(
      await userApiKeyRepository.reactivateByIds(userId, [{ id: suspended.id, status: ApiKeyStatus.ACTIVE }], 'batch-1')
    ).toBe(0);
    expect((await UserApiKey.findById(suspended.id).lean())?.status).toBe(ApiKeyStatus.DISABLED);
  });
});
