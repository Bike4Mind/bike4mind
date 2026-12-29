import { beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { setupMongoTest } from '../../__test__/utils';
import { findSignupUsernames } from './signupUsernames';
import { User } from './UserModel';

const until = new Date('2026-06-08T00:00:00Z');
const since = new Date('2026-06-01T00:00:00Z');

describe('findSignupUsernames', () => {
  setupMongoTest();
  beforeEach(async () => {
    await User.collection.deleteMany({});
  });

  const signup = async (username: string, extra: Record<string, unknown> = {}) => {
    const _id = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id, username, createdAt: until, ...extra });
    return String(_id);
  };
  const find = (excludeUserId: string, maxRows = 10) =>
    findSignupUsernames({ prefix: 'drift', excludeUserId, since, until, maxRows });

  it('returns the other matching accounts in the window, banned and deleted ones included', async () => {
    const self = await signup('drift100001');
    await signup('Drift100002', { isBanned: true });
    await signup('drift100003', { deletedAt: until, createdAt: since });
    await signup('stone100004');
    await signup('adrift100005');
    await signup('drift100006', { createdAt: new Date(since.getTime() - 1) });
    await signup('drift100007', { createdAt: new Date(until.getTime() + 1) });
    expect((await find(self))?.sort()).toEqual(['Drift100002', 'drift100003']);
  });

  it('answers null rather than a short list once the row cap is passed', async () => {
    const self = await signup('drift100001');
    await signup('drift100002');
    await signup('drift100003');
    expect(await find(self, 2)).toHaveLength(2);
    expect(await find(self, 1)).toBeNull();
  });

  it('refuses a prefix that is not plain letters', async () => {
    await expect(findSignupUsernames({ prefix: 'dr.*', excludeUserId: 'x', since, until, maxRows: 1 })).rejects.toThrow(
      'letters only'
    );
  });

  it('searches by creation time, not by scanning every account', async () => {
    await User.createIndexes();
    const self = await signup('drift100001');
    const plan = await User.find({
      createdAt: { $gte: since, $lte: until },
      username: { $regex: '^\\s*drift', $options: 'i' },
      _id: { $ne: self },
    }).explain('queryPlanner');
    expect(JSON.stringify(plan)).not.toContain('"COLLSCAN"');
  });
});
