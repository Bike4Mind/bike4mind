import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { ORG_CREDIT_BALANCE_CAP, USER_CREDIT_BALANCE_CAP } from '@bike4mind/common';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../__test__/createMongoServer';
import { Agent } from '../models/ai/AgentModel';
import { User, userRepository } from '../models/auth/UserModel';
import { Organization, organizationRepository } from '../models/infra/admin/OrganizationModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await User.deleteMany({});
  await Organization.deleteMany({});
});

const seedUser = async (currentCredits: number) => {
  const user = await User.create({ username: `u-${new mongoose.Types.ObjectId()}`, name: 'Cap fixture' });
  await User.collection.updateOne({ _id: user._id }, { $set: { currentCredits } });
  return String(user._id);
};
const userBalance = async (id: string) =>
  (await User.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }))?.currentCredits;

const seedOrg = async (currentCredits: number) => {
  const org = await Organization.create({ name: 'Cap fixture', userId: 'org-owner', users: [], groups: [] });
  await Organization.collection.updateOne({ _id: org._id }, { $set: { currentCredits } });
  return String(org._id);
};
const orgBalance = async (id: string) =>
  (await Organization.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }))?.currentCredits;

const CAP = USER_CREDIT_BALANCE_CAP;

describe('UserRepository.incrementCreditsCapped (clamp)', () => {
  it('adds in full under the cap and returns the post-update holder', async () => {
    const id = await seedUser(100);
    const result = await userRepository.incrementCreditsCapped(id, 50, CAP, { mode: 'clamp' });
    expect(result).toMatchObject({ creditsAdded: 50, balanceBefore: 100 });
    expect(result?.holder.currentCredits).toBe(150);
    expect(await userBalance(id)).toBe(150);
  });

  it('adds only the room left when the addition crosses the cap', async () => {
    const id = await seedUser(CAP - 30);
    const result = await userRepository.incrementCreditsCapped(id, 100, CAP, { mode: 'clamp' });
    expect(result).toMatchObject({ creditsAdded: 30, balanceBefore: CAP - 30 });
    expect(result?.holder.currentCredits).toBe(CAP);
    expect(await userBalance(id)).toBe(CAP);
  });

  it('adds nothing at the cap', async () => {
    const id = await seedUser(CAP);
    expect(await userRepository.incrementCreditsCapped(id, 100, CAP, { mode: 'clamp' })).toMatchObject({
      creditsAdded: 0,
    });
    expect(await userBalance(id)).toBe(CAP);
  });

  it('leaves a balance already over the cap untouched', async () => {
    const id = await seedUser(CAP + 5_000);
    expect(await userRepository.incrementCreditsCapped(id, 100, CAP, { mode: 'clamp' })).toMatchObject({
      creditsAdded: 0,
      balanceBefore: CAP + 5_000,
    });
    expect(await userBalance(id)).toBe(CAP + 5_000);
  });

  it('treats a missing balance as zero', async () => {
    const user = await User.create({ username: `u-${new mongoose.Types.ObjectId()}`, name: 'No balance' });
    await User.collection.updateOne({ _id: user._id }, { $unset: { currentCredits: '' } });
    const result = await userRepository.incrementCreditsCapped(String(user._id), 40, CAP, { mode: 'clamp' });
    expect(result).toMatchObject({ creditsAdded: 40, balanceBefore: 0 });
    expect(await userBalance(String(user._id))).toBe(40);
  });

  it('never takes the balance past the cap under concurrent additions', async () => {
    const id = await seedUser(CAP - 1_000);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => userRepository.incrementCreditsCapped(id, 150, CAP, { mode: 'clamp' }))
    );
    expect(results.reduce((sum, result) => sum + (result?.creditsAdded ?? 0), 0)).toBe(1_000);
    expect(await userBalance(id)).toBe(CAP);
  });

  it('resolves null for a missing user', async () => {
    expect(
      await userRepository.incrementCreditsCapped(String(new mongoose.Types.ObjectId()), 10, CAP, { mode: 'clamp' })
    ).toBeNull();
  });

  it('stamps lastCreditsPurchasedAt only when credits landed', async () => {
    const under = await seedUser(0);
    await userRepository.incrementCreditsCapped(under, 10, CAP, { mode: 'clamp', updateLastCreditsPurchasedAt: true });
    expect(
      (await User.collection.findOne({ _id: new mongoose.Types.ObjectId(under) }))?.lastCreditsPurchasedAt
    ).toBeInstanceOf(Date);

    const full = await seedUser(CAP);
    await userRepository.incrementCreditsCapped(full, 10, CAP, { mode: 'clamp', updateLastCreditsPurchasedAt: true });
    const fullStamp = (await User.collection.findOne({ _id: new mongoose.Types.ObjectId(full) }))
      ?.lastCreditsPurchasedAt;
    expect(fullStamp).not.toBeInstanceOf(Date);
  });
});

describe('UserRepository.incrementCreditsCapped (refuse)', () => {
  it('adds all of an addition that fits', async () => {
    const id = await seedUser(CAP - 100);
    expect(await userRepository.incrementCreditsCapped(id, 100, CAP, { mode: 'refuse' })).toMatchObject({
      creditsAdded: 100,
    });
    expect(await userBalance(id)).toBe(CAP);
  });

  it('adds nothing of an addition that does not fit', async () => {
    const id = await seedUser(CAP - 100);
    expect(await userRepository.incrementCreditsCapped(id, 101, CAP, { mode: 'refuse' })).toMatchObject({
      creditsAdded: 0,
      balanceBefore: CAP - 100,
    });
    expect(await userBalance(id)).toBe(CAP - 100);
  });

  it('lets only what fits through under concurrent additions', async () => {
    const id = await seedUser(CAP - 1_000);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => userRepository.incrementCreditsCapped(id, 300, CAP, { mode: 'refuse' }))
    );
    const added = results.map(result => result?.creditsAdded ?? 0);
    expect(added.filter(credits => credits === 300)).toHaveLength(3);
    expect(added.filter(credits => credits !== 300 && credits !== 0)).toHaveLength(0);
    expect(await userBalance(id)).toBe(CAP - 100);
  });
});

describe('OrganizationRepository.incrementCreditsCapped', () => {
  it('clamps at the organization cap', async () => {
    const id = await seedOrg(ORG_CREDIT_BALANCE_CAP - 10);
    const result = await organizationRepository.incrementCreditsCapped(id, 50, ORG_CREDIT_BALANCE_CAP, {
      mode: 'clamp',
    });
    expect(result).toMatchObject({ creditsAdded: 10, balanceBefore: ORG_CREDIT_BALANCE_CAP - 10 });
    expect(result?.holder.currentCredits).toBe(ORG_CREDIT_BALANCE_CAP);
    expect(await orgBalance(id)).toBe(ORG_CREDIT_BALANCE_CAP);
  });

  it('never takes the balance past the cap under concurrent additions', async () => {
    const id = await seedOrg(ORG_CREDIT_BALANCE_CAP - 500);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        organizationRepository.incrementCreditsCapped(id, 120, ORG_CREDIT_BALANCE_CAP, { mode: 'clamp' })
      )
    );
    expect(results.reduce((sum, result) => sum + (result?.creditsAdded ?? 0), 0)).toBe(500);
    expect(await orgBalance(id)).toBe(ORG_CREDIT_BALANCE_CAP);
  });
});

describe('UserRepository.ownedAgentCredits', () => {
  const seedAgent = (userId: string, currentCredits: number | null, extra: Record<string, unknown> = {}) =>
    Agent.create({
      name: `agent-${new mongoose.Types.ObjectId()}`,
      description: 'Cap fixture',
      userId,
      ...(currentCredits === null ? {} : { currentCredits }),
      ...extra,
    });

  beforeEach(async () => {
    await Agent.deleteMany({}, { hardDelete: true });
  });

  it('is 0 for a user with no agents', async () => {
    expect(await userRepository.ownedAgentCredits(await seedUser(100))).toBe(0);
  });

  it("sums the balances of the user's live agents only", async () => {
    const id = await seedUser(0);
    const other = await seedUser(0);
    await seedAgent(id, 400);
    await seedAgent(id, 250);
    await seedAgent(id, null);
    await seedAgent(id, 9_999, { deletedAt: new Date() });
    await seedAgent(other, 7_777);

    expect(await userRepository.ownedAgentCredits(id)).toBe(650);
  });
});
