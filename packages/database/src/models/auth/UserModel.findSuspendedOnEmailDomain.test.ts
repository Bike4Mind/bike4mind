import { beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { setupMongoTest } from '../../__test__/utils';
import { User, userRepository } from './UserModel';

const seed = async (email: string, fields: Record<string, unknown> = {}) => {
  const _id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id, username: `u-${_id}`, name: 'Fixture', email, isBanned: true, ...fields });
  return String(_id);
};

describe('UserRepository.findSuspendedOnEmailDomain', () => {
  setupMongoTest();
  beforeEach(async () => {
    await User.deleteMany({});
  });

  it('returns suspended accounts on the domain and its subdomains with their category', async () => {
    const plain = await seed('a@held-co.test');
    const categorized = await seed('B@Sub.Held-Co.test ', { suspensionReasonCategory: 'multiple_accounts' });
    const deleted = await seed('c@held-co.test', { deletedAt: new Date() });
    await seed('active@held-co.test', { isBanned: false });
    await seed('d@notheld-co.test');
    await seed('e@held-co.test.example');
    await seed('f@heldXco.test');

    const found = await userRepository.findSuspendedOnEmailDomain('held-co.test', 10);
    expect(new Set(found.map(({ userId }) => userId))).toEqual(new Set([plain, categorized, deleted]));
    expect(found.find(({ userId }) => userId === categorized)?.category).toBe('multiple_accounts');
    expect(found.find(({ userId }) => userId === plain)?.category).toBeNull();
  });

  it('caps the rows at the limit and matches nothing for an empty domain', async () => {
    await Promise.all(['a', 'b', 'c'].map(name => seed(`${name}@held-co.test`)));
    expect(await userRepository.findSuspendedOnEmailDomain('held-co.test', 2)).toHaveLength(2);
    expect(await userRepository.findSuspendedOnEmailDomain(' ', 2)).toEqual([]);
  });
});
