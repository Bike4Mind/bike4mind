import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
vi.mock('sst', () => ({ Resource: { App: { name: 'test', stage: 'dev' } } }));
vi.mock('./relayDb', () => ({ connectRelayDb: vi.fn() }));

import { User, UserApiKey } from '@bike4mind/database';
import { newAccountKeyStages } from '../cron/newAccountKeyStages';
import { loadNewKeyAccounts } from './newAccountKeysDetail';

const since = new Date('2026-01-02T11:00:00Z');
const until = new Date('2026-01-02T12:00:00Z');
const mintedAt = new Date('2026-01-02T11:30:00Z');

describe('loadNewKeyAccounts against MongoDB', () => {
  let server: Awaited<ReturnType<typeof createMongoServer>>;

  beforeAll(async () => {
    server = await createMongoServer();
    await mongoose.connect(server.getUri());
  });
  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), UserApiKey.deleteMany({})]);
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await server?.stop();
  });

  it('returns exactly the accounts and keys the census counts', async () => {
    const id = () => new mongoose.Types.ObjectId();
    const young = {
      _id: id(),
      createdAt: mintedAt,
      username: 'mira4821',
      email: 'a@example.org',
      isBanned: true,
      riskScore: { reviewState: 'pending' },
      signupMeta: { ip: '203.0.113.9' },
    };
    const bare = { _id: id(), createdAt: mintedAt };
    const old = { _id: id(), createdAt: new Date('2025-12-01T00:00:00Z') };
    const synthetic = { _id: id(), createdAt: mintedAt, isSynthetic: true };
    await User.collection.insertMany([young, bare, old, synthetic].map((user, i) => ({ username: `n${i}`, ...user })));
    await User.collection.updateOne({ _id: bare._id }, { $unset: { username: 1 } });
    const key = (owner: { _id: mongoose.Types.ObjectId }, createdAt = mintedAt, createdFrom = 'dashboard') => ({
      userId: String(owner._id),
      createdAt,
      keyHash: String(id()),
      keyPrefix: String(id()),
      metadata: { createdFrom },
    });
    await UserApiKey.collection.insertMany([
      key(young),
      key(young),
      key(bare),
      key(bare, mintedAt, 'oauth-exchange'),
      key(young, until),
      key(old),
      key(synthetic),
    ]);

    const accounts = await loadNewKeyAccounts({ since, until });
    expect(accounts).toEqual([
      {
        userId: String(young._id),
        keys: 2,
        username: 'mira4821',
        email: 'a@example.org',
        createdAt: mintedAt,
        suspended: true,
        inRiskReview: true,
        signupIp: '203.0.113.9',
      },
      {
        userId: String(bare._id),
        keys: 1,
        username: null,
        email: null,
        createdAt: mintedAt,
        suspended: false,
        inRiskReview: false,
        signupIp: null,
      },
    ]);
    const [census] = await UserApiKey.aggregate<{ count: number }>([
      ...newAccountKeyStages(since, until),
      { $count: 'count' },
    ]);
    expect(accounts.reduce((sum, account) => sum + account.keys, 0)).toBe(census.count);
  });

  it('bounds the keys with the declared createdAt index', async () => {
    await UserApiKey.collection.createIndex({ createdAt: 1 });
    const plan = JSON.stringify(await UserApiKey.collection.aggregate(newAccountKeyStages(since, until)).explain());
    expect(plan).toContain('"indexName":"createdAt_1"');
    expect(plan).not.toContain('COLLSCAN');
  });
});
