import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { User, userRepository } from './UserModel';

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
  await User.deleteMany({});
});

const makeUser = (overrides: Record<string, unknown> = {}) =>
  User.create({
    username: `user-${Math.random()}`,
    name: 'Test User',
    email: `${Math.random()}@example.com`,
    emailVerified: true,
    ...overrides,
  });

const idsOf = async (...users: Array<{ _id: unknown }>) =>
  (await userRepository.findDigestRecipientsByIds(users.map(u => String(u._id)))).map(r => r.id);

describe('UserRepository.findDigestRecipientsByIds', () => {
  it('returns a verified, active, emailed user with the entitlement fields', async () => {
    const user = await makeUser({ email: 'a@example.com', tags: ['pro'], isAdmin: true });
    const rows = await userRepository.findDigestRecipientsByIds([String(user._id)]);
    expect(rows).toEqual([
      {
        id: String(user._id),
        email: 'a@example.com',
        isAdmin: true,
        tags: ['pro'],
        lastCreditsPurchasedAt: null,
        serviceAccountOrganizationId: null,
      },
    ]);
  });

  it('excludes an unverified address', async () => {
    expect(await idsOf(await makeUser({ emailVerified: false }))).toEqual([]);
  });

  it('excludes a user with a pending account deletion, and includes one whose deletion was cancelled', async () => {
    const pending = await makeUser({ deletion: { requestedAt: new Date(), scheduledFor: new Date(), source: 'self' } });
    const cancelled = await makeUser();
    await User.updateOne({ _id: cancelled._id }, { $set: { deletion: null } });
    expect(await idsOf(pending, cancelled)).toEqual([String(cancelled._id)]);
  });

  it('excludes a banned user', async () => {
    const banned = await makeUser({ isBanned: true });
    const ok = await makeUser();
    expect(await idsOf(banned, ok)).toEqual([String(ok._id)]);
  });

  it('excludes a soft-deleted user and a user with no email', async () => {
    const gone = await makeUser();
    await User.collection.updateOne({ _id: gone._id }, { $set: { deletedAt: new Date() } });
    const emailless = await makeUser({ email: '' });
    expect(await idsOf(gone, emailless)).toEqual([]);
  });

  it('short-circuits on an empty id list', async () => {
    expect(await userRepository.findDigestRecipientsByIds([])).toEqual([]);
  });
});
