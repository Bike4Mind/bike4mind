import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { loadCaseBriefAccounts } from './caseBriefAccounts';
import { User } from './UserModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
afterEach(async () => {
  await User.collection.deleteMany({});
});

const CREATED = new Date('2026-11-01T12:00:00Z');

describe('loadCaseBriefAccounts', () => {
  it('reads the brief facts of every given account in one query, deleted ones included', async () => {
    const full = new Types.ObjectId();
    const bare = new Types.ObjectId();
    await User.collection.insertMany([
      {
        _id: full,
        email: 'person@example.test',
        username: 'person',
        name: 'Test Person',
        createdAt: CREATED,
        signupMeta: { ip: '198.51.100.7', asn: 64501, isDatacenter: false, wafAnonIp: false },
        signupGrant: { stage: 'signup', signupCredits: 500, unlockCredits: 1500, creditsReleased: 500 },
        loginRecords: [{ screenResolution: '390x844', devicePixelRatio: 3, userAgent: 'Test UA' }],
        deletedAt: new Date(),
      },
      {
        _id: bare,
        username: 'bare',
        name: 'Bare',
        isBanned: true,
        disputePending: true,
        moderation: { status: 'suspended', hitCount: 3 },
        signupMeta: { asn: 0, wafAnonIp: true },
      },
    ]);
    const find = vi.spyOn(User, 'find');

    const rows = await loadCaseBriefAccounts([full.toString(), bare.toString(), full.toString(), 'not-an-id']);

    expect(find).toHaveBeenCalledTimes(1);
    find.mockRestore();
    const byId = new Map(rows.map(row => [row.userId, row]));
    expect(byId.get(full.toString())).toEqual({
      userId: full.toString(),
      email: 'person@example.test',
      username: 'person',
      name: 'Test Person',
      createdAt: CREATED,
      signupIp: '198.51.100.7',
      signupAsn: 64501,
      hostingNetwork: false,
      grantCredits: 2000,
      suspension: null,
      disputePending: false,
      moderation: null,
      devices: [{ screenResolution: '390x844', devicePixelRatio: 3, userAgent: 'Test UA' }],
    });
    expect(byId.get(bare.toString())).toMatchObject({
      email: null,
      signupAsn: null,
      hostingNetwork: true,
      grantCredits: null,
      suspension: { category: null },
      disputePending: true,
      moderation: { status: 'suspended' },
      devices: [],
    });
  });

  it('reads nothing for no valid ids', async () => {
    const find = vi.spyOn(User, 'find');
    expect(await loadCaseBriefAccounts(['nope'])).toEqual([]);
    expect(find).not.toHaveBeenCalled();
    find.mockRestore();
  });
});
