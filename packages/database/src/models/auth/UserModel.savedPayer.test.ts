import { describe, it, expect } from 'vitest';
import mongoose from 'mongoose';
import { User, userRepository } from './UserModel';
import { Organization } from '../infra/admin/OrganizationModel';
import { setupMongoTest } from '../../__test__/utils';

setupMongoTest();

const ORG_A = new mongoose.Types.ObjectId().toString();
const ORG_B = new mongoose.Types.ObjectId().toString();

const createUser = async (payer: { organizationId?: string | null; hasChosenPayer?: boolean } = {}) => {
  const suffix = new mongoose.Types.ObjectId().toString();
  const { insertedId } = await User.collection.insertOne({
    username: `user-${suffix}`,
    name: 'Payer Test',
    ...payer,
    ...(payer.organizationId ? { organizationId: new mongoose.Types.ObjectId(payer.organizationId) } : {}),
  });
  return insertedId.toString();
};

const payerOf = async (userId: string) => {
  const user = await User.findById(userId).lean();
  return { organizationId: user?.organizationId?.toString() ?? null, hasChosenPayer: user?.hasChosenPayer };
};

describe('UserRepository saved payer', () => {
  it('records a choice, Personal included', async () => {
    const userId = await createUser();
    await userRepository.savePayerChoice(userId, ORG_A);
    expect(await payerOf(userId)).toEqual({ organizationId: ORG_A, hasChosenPayer: true });

    await userRepository.savePayerChoice(userId, null);
    expect(await payerOf(userId)).toEqual({ organizationId: null, hasChosenPayer: true });
  });

  it.each([
    ['never set', {}],
    ['stored as null', { organizationId: null }],
  ])('lets the first organization joined pay when the payer was %s', async (_label, payer) => {
    const userId = await createUser(payer);
    expect(await userRepository.fillPayerOnJoin(userId, ORG_A)).toBe(true);
    // A join is not a choice, so the user still counts as never having picked.
    expect(await payerOf(userId)).toEqual({ organizationId: ORG_A, hasChosenPayer: undefined });
  });

  it.each([
    ['Personal the user chose', { organizationId: null, hasChosenPayer: true }],
    ['an organization the user chose', { organizationId: ORG_B, hasChosenPayer: true }],
    ['an organization set before choices were recorded', { organizationId: ORG_B }],
  ])('a join never replaces %s', async (_label, payer) => {
    const userId = await createUser(payer);
    await Organization.collection.insertOne({ _id: new mongoose.Types.ObjectId(ORG_B), name: 'B', userId });
    const before = await payerOf(userId);
    expect(await userRepository.fillPayerOnJoin(userId, ORG_A)).toBe(false);
    expect(await payerOf(userId)).toEqual(before);
  });

  it.each([true, undefined])('replaces a payer the user is no longer a member of (chosen: %s)', async chosen => {
    const userId = await createUser({ organizationId: ORG_B, ...(chosen && { hasChosenPayer: chosen }) });
    expect(await userRepository.fillPayerOnJoin(userId, ORG_A)).toBe(true);
    expect(await payerOf(userId)).toEqual({ organizationId: ORG_A, hasChosenPayer: undefined });
  });

  it('a departure clears the payer and forgets the choice, so a later organization can pay', async () => {
    const userId = await createUser({ organizationId: ORG_A, hasChosenPayer: true });
    await userRepository.clearPayerForOrganization(userId, ORG_A);
    expect(await payerOf(userId)).toEqual({ organizationId: null, hasChosenPayer: undefined });
    expect(await userRepository.fillPayerOnJoin(userId, ORG_B)).toBe(true);
  });

  it.each([
    ['another organization', { organizationId: ORG_B, hasChosenPayer: true }],
    ['Personal', { organizationId: null, hasChosenPayer: true }],
  ])('a departure keeps a choice of %s', async (_label, payer) => {
    const userId = await createUser(payer);
    const before = await payerOf(userId);
    await userRepository.clearPayerForOrganization(userId, ORG_A);
    expect(await payerOf(userId)).toEqual(before);
  });

  it('deleting an organization resets only the users it was paying for', async () => {
    const paidFor = await createUser({ organizationId: ORG_A, hasChosenPayer: true });
    const elsewhere = await createUser({ organizationId: ORG_B, hasChosenPayer: true });
    await userRepository.clearOrganizationPointer(ORG_A);
    expect(await payerOf(paidFor)).toEqual({ organizationId: null, hasChosenPayer: undefined });
    expect(await payerOf(elsewhere)).toEqual({ organizationId: ORG_B, hasChosenPayer: true });
  });

  it('resetPayer forgets any choice', async () => {
    const userId = await createUser({ organizationId: null, hasChosenPayer: true });
    await userRepository.resetPayer(userId);
    expect(await payerOf(userId)).toEqual({ organizationId: null, hasChosenPayer: undefined });
  });
});
