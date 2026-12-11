import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { withTransaction } from '@bike4mind/db-core';
import { createMongoReplSet, MONGO_TEST_TIMEOUT_MS, settleAutoIndexBuilds } from '../../__test__/createMongoServer';
import { User } from '../auth/UserModel';
import { RegistrationInvite } from '../auth/RegistrationInviteModel';
import { PartnerSignupRule } from '../auth/PartnerSignupRuleModel';
import { PackageInviterAssignment } from '../auth/PackageInviterAssignmentModel';
import {
  GrantPackage,
  GrantPackageDayCount,
  GrantPackageRedemption,
  grantPackageRepository,
} from './GrantPackageModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoReplSet>>;
const models = [
  GrantPackage,
  GrantPackageRedemption,
  GrantPackageDayCount,
  User,
  RegistrationInvite,
  PartnerSignupRule,
  PackageInviterAssignment,
];

beforeAll(async () => {
  server = await createMongoReplSet();
  mongoose.set('transactionAsyncLocalStorage', true);
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  for (const m of models) await m.createCollection();
  await GrantPackageRedemption.createIndexes();
  await GrantPackageDayCount.createIndexes();
});

beforeEach(async () => {
  for (const m of models) await m.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const createPackage = async (
  overrides: Partial<{ totalCap: number | null; dailyCap: number | null; active: boolean; expiresAt: Date | null }>
) =>
  String(
    (
      await GrantPackage.create({
        name: 'Synthetic package',
        credits: 100,
        totalCap: null,
        dailyCap: null,
        createdBy: 'synthetic-admin',
        ...overrides,
      })
    )._id
  );

const reload = async (id: string) => (await GrantPackage.findById(id).lean())!;

describe('GrantPackageRepository.reserveRedemption', () => {
  it('admits exactly one of five concurrent redemptions against a total cap of 1', async () => {
    const id = await createPackage({ totalCap: 1 });
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(n => grantPackageRepository.reserveRedemption(id, `user-${n}`))
    );
    expect(results.filter(r => r.outcome === 'reserved')).toHaveLength(1);
    expect(results.filter(r => r.outcome === 'refused' && r.reason === 'total_cap')).toHaveLength(4);
    const pkg = await reload(id);
    expect(pkg.redeemedTotal).toBe(1);
    expect(pkg.capHits).toBe(4);
    expect(pkg.lastCapHitAt).toBeInstanceOf(Date);
  });

  it('admits exactly one of five concurrent redemptions against a daily cap of 1 and keeps the total in step', async () => {
    const id = await createPackage({ dailyCap: 1 });
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(n => grantPackageRepository.reserveRedemption(id, `user-${n}`))
    );
    expect(results.filter(r => r.outcome === 'reserved')).toHaveLength(1);
    expect(results.filter(r => r.outcome === 'refused' && r.reason === 'daily_cap')).toHaveLength(4);
    expect((await reload(id)).redeemedTotal).toBe(1);
  });

  it('resets the daily cap on the next UTC day', async () => {
    const id = await createPackage({ dailyCap: 1 });
    const day1 = new Date('2026-01-01T23:00:00Z');
    expect((await grantPackageRepository.reserveRedemption(id, 'a', day1)).outcome).toBe('reserved');
    expect(await grantPackageRepository.reserveRedemption(id, 'b', day1)).toEqual({
      outcome: 'refused',
      reason: 'daily_cap',
    });
    expect((await grantPackageRepository.reserveRedemption(id, 'b', new Date('2026-01-02T01:00:00Z'))).outcome).toBe(
      'reserved'
    );
  });

  it('treats both caps null as unlimited', async () => {
    const id = await createPackage({});
    for (const n of [1, 2, 3]) {
      expect((await grantPackageRepository.reserveRedemption(id, `user-${n}`)).outcome).toBe('reserved');
    }
    expect((await reload(id)).redeemedTotal).toBe(3);
  });

  it('refuses an inactive or unknown package', async () => {
    const id = await createPackage({ active: false });
    expect(await grantPackageRepository.reserveRedemption(id, 'a')).toEqual({ outcome: 'refused', reason: 'inactive' });
    expect(await grantPackageRepository.reserveRedemption('not-an-id', 'a')).toEqual({
      outcome: 'refused',
      reason: 'inactive',
    });
  });

  it('refuses an expired package without counting it or recording a cap hit', async () => {
    const now = new Date('2026-06-01T12:00:00Z');
    const id = await createPackage({ totalCap: 5, dailyCap: 5, expiresAt: now });
    expect(await grantPackageRepository.reserveRedemption(id, 'a', now)).toEqual({
      outcome: 'refused',
      reason: 'expired',
    });
    const pkg = await reload(id);
    expect(pkg.redeemedTotal).toBe(0);
    expect(pkg.capHits).toBe(0);
    expect(await GrantPackageDayCount.countDocuments({ packageId: id })).toBe(0);

    const later = await createPackage({ expiresAt: new Date('2026-06-02T00:00:00Z') });
    expect((await grantPackageRepository.reserveRedemption(later, 'a', now)).outcome).toBe('reserved');
  });

  it('refuses when the package is expired at write time even if the earlier read saw it live', async () => {
    const now = new Date('2026-06-01T12:00:00Z');
    const id = await createPackage({ totalCap: 5, dailyCap: 5, expiresAt: new Date('2026-06-01T11:00:00Z') });
    const stale = { ...(await reload(id)), expiresAt: null };
    vi.spyOn(GrantPackage, 'findById').mockReturnValueOnce({ lean: async () => stale } as never);
    expect(await grantPackageRepository.reserveRedemption(id, 'a', now)).toEqual({
      outcome: 'refused',
      reason: 'expired',
    });
    const pkg = await reload(id);
    expect(pkg.redeemedTotal).toBe(0);
    expect(pkg.capHits).toBe(0);
    expect((await GrantPackageDayCount.findOne({ packageId: id }).lean())?.count).toBe(0);
  });

  it('returns already for a repeat redemption by the same account without counting it twice', async () => {
    const id = await createPackage({ totalCap: 1 });
    expect((await grantPackageRepository.reserveRedemption(id, 'a')).outcome).toBe('reserved');
    const again = await grantPackageRepository.reserveRedemption(id, 'a');
    expect(again.outcome).toBe('already');
    if (again.outcome !== 'refused') await again.release();
    expect((await reload(id)).redeemedTotal).toBe(1);
    expect(await GrantPackageRedemption.countDocuments({ packageId: id })).toBe(1);
  });

  it('counts concurrent redemptions by the same account once', async () => {
    const id = await createPackage({ totalCap: 10, dailyCap: 10 });
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(() => grantPackageRepository.reserveRedemption(id, 'same-user'))
    );
    expect(results.filter(r => r.outcome === 'reserved')).toHaveLength(1);
    expect(results.filter(r => r.outcome === 'already')).toHaveLength(4);
    expect((await reload(id)).redeemedTotal).toBe(1);
    expect((await GrantPackageDayCount.findOne({ packageId: id }).lean())?.count).toBe(1);
  });

  it('hands back the counts when recording the redemption fails for a non-duplicate reason', async () => {
    const id = await createPackage({ totalCap: 1, dailyCap: 1 });
    const spy = vi.spyOn(GrantPackageRedemption, 'create').mockRejectedValueOnce(new Error('write failed'));
    await expect(grantPackageRepository.reserveRedemption(id, 'a')).rejects.toThrow('write failed');
    spy.mockRestore();
    expect((await reload(id)).redeemedTotal).toBe(0);
    expect((await GrantPackageDayCount.findOne({ packageId: id }).lean())?.count).toBe(0);
    expect((await grantPackageRepository.reserveRedemption(id, 'b')).outcome).toBe('reserved');
  });

  it('release frees the total and daily slot exactly once', async () => {
    const id = await createPackage({ totalCap: 1, dailyCap: 1 });
    const first = await grantPackageRepository.reserveRedemption(id, 'a');
    if (first.outcome === 'refused') throw new Error('expected a reservation');
    await first.release();
    await first.release();
    expect((await reload(id)).redeemedTotal).toBe(0);
    expect((await GrantPackageDayCount.findOne({ packageId: id }).lean())?.count).toBe(0);
    expect((await grantPackageRepository.reserveRedemption(id, 'b')).outcome).toBe('reserved');
  });

  it('rolls back a redemption with its transaction but keeps the cap-hit record of a refusal', async () => {
    const id = await createPackage({ totalCap: 1 });
    await expect(
      withTransaction(async () => {
        await grantPackageRepository.reserveRedemption(id, 'a');
        throw new Error('signup failed later');
      })
    ).rejects.toThrow('signup failed later');
    expect((await reload(id)).redeemedTotal).toBe(0);
    expect(await GrantPackageRedemption.countDocuments()).toBe(0);

    await grantPackageRepository.reserveRedemption(id, 'b');
    await expect(
      withTransaction(async () => {
        const refused = await grantPackageRepository.reserveRedemption(id, 'c');
        throw new Error(refused.outcome);
      })
    ).rejects.toThrow('refused');
    const pkg = await reload(id);
    expect(pkg.redeemedTotal).toBe(1);
    expect(pkg.capHits).toBe(1);
  });
});

describe('GrantPackageRepository.isInboxClaimed', () => {
  it('reports whether any account holds the canonical inbox claim', async () => {
    await User.collection.insertOne({ username: 'claimed', freeCreditClaimEmail: 'someone@gmail.com' });
    expect(await grantPackageRepository.isInboxClaimed('someone@gmail.com')).toBe(true);
    expect(await grantPackageRepository.isInboxClaimed('other@gmail.com')).toBe(false);
  });
});

describe('GrantPackageRepository admin reads and writes', () => {
  it("lists packages with today's daily-cap count and leaves other days out", async () => {
    const now = new Date('2026-03-01T12:00:00Z');
    const capped = await createPackage({ dailyCap: 5 });
    const open = await createPackage({});
    await grantPackageRepository.reserveRedemption(capped, 'user-1', now);
    await grantPackageRepository.reserveRedemption(capped, 'user-2', new Date('2026-02-28T12:00:00Z'));

    const page = await grantPackageRepository.listPackages({ page: 1, limit: 25, now });
    const byId = new Map(page.data.map(pkg => [pkg.id, pkg]));
    expect(page.meta.total).toBe(2);
    expect(byId.get(capped)).toMatchObject({ redeemedToday: 1, redeemedTotal: 2 });
    expect(byId.get(open)).toMatchObject({ redeemedToday: 0 });
  });

  it('filters the list and its total by status, counting an expired active package as active', async () => {
    const active = await createPackage({});
    const expired = await createPackage({ expiresAt: new Date('2020-01-01T00:00:00Z') });
    const inactive = await createPackage({ active: false });
    const ids = async (status?: 'active' | 'inactive' | 'all') => {
      const page = await grantPackageRepository.listPackages({ page: 1, limit: 25, status });
      return { ids: page.data.map(pkg => pkg.id).sort(), total: page.meta.total };
    };

    expect(await ids('active')).toEqual({ ids: [active, expired].sort(), total: 2 });
    expect(await ids('inactive')).toEqual({ ids: [inactive], total: 1 });
    expect(await ids('all')).toEqual({ ids: [active, expired, inactive].sort(), total: 3 });
    expect(await ids()).toEqual({ ids: [active, expired, inactive].sort(), total: 3 });
  });

  it('creates and patches a package, and returns null for an unknown id', async () => {
    const created = await grantPackageRepository.create({
      name: 'Launch',
      credits: 100,
      totalCap: 1,
      dailyCap: null,
      createdBy: 'synthetic-admin',
    });
    const updated = await grantPackageRepository.updatePackage(created.id, {
      totalCap: null,
      reason: 'Internal testing',
    });
    expect(updated).toMatchObject({ totalCap: null, reason: 'Internal testing', redeemedTotal: 0, active: true });
    expect(
      await grantPackageRepository.updatePackage(new mongoose.Types.ObjectId().toString(), { active: false })
    ).toBeNull();
  });
});

describe('GrantPackageRepository entitlements', () => {
  it('defaults entitlements to empty and stores them on create and update', async () => {
    const id = await createPackage({});
    expect((await reload(id)).entitlements).toEqual([]);

    const created = await grantPackageRepository.create({
      name: 'Partner prospect',
      credits: 0,
      totalCap: null,
      dailyCap: null,
      entitlements: ['partner:pro'],
      createdBy: 'synthetic-admin',
    });
    expect(created.entitlements).toEqual(['partner:pro']);

    const updated = await grantPackageRepository.updatePackage(created.id, { entitlements: [] });
    expect(updated?.entitlements).toEqual([]);
  });
});

describe('GrantPackageRepository delete', () => {
  const addReferences = async (id: string) => {
    await GrantPackageRedemption.create({ packageId: id, userId: 'u1', day: '2026-03-01', dayCounted: true });
    await GrantPackageDayCount.create({ packageId: id, day: '2026-03-01', count: 1 });
    await RegistrationInvite.collection.insertOne({ grantPackageId: id, code: 'ZZ1', status: 'expired' });
    await PartnerSignupRule.collection.insertOne({ grantPackageId: id, domain: 'example.test' });
    await PackageInviterAssignment.collection.insertOne({ grantPackageId: id, userId: 'u2', revokedAt: new Date() });
    await User.collection.insertOne({ grantPackageId: id, email: 'stamped@example.test' });
  };

  it('counts every kind of reference, revoked assignments and spent invites included', async () => {
    const id = await createPackage({ active: false });
    expect(await grantPackageRepository.referenceCounts(id)).toEqual({
      redemptions: 0,
      invites: 0,
      partnerRules: 0,
      assignments: 0,
      users: 0,
    });
    await addReferences(id);
    expect(await grantPackageRepository.referenceCounts(id)).toEqual({
      redemptions: 1,
      invites: 1,
      partnerRules: 1,
      assignments: 1,
      users: 1,
    });
  });

  it('deletes the package and its day counts, and nothing for another package', async () => {
    const id = await createPackage({ active: false });
    const other = await createPackage({});
    await GrantPackageDayCount.create({ packageId: id, day: '2026-03-01', count: 1 });
    await GrantPackageDayCount.create({ packageId: other, day: '2026-03-01', count: 1 });
    expect(await grantPackageRepository.deletePackage(id)).toBe(true);
    expect(await GrantPackage.findById(id)).toBeNull();
    expect(await GrantPackageDayCount.countDocuments({ packageId: id })).toBe(0);
    expect(await GrantPackageDayCount.countDocuments({ packageId: other })).toBe(1);
    expect(await grantPackageRepository.deletePackage(id)).toBe(false);
    expect(await grantPackageRepository.deletePackage('not-an-id')).toBe(false);
  });

  it('cascades for test teardown and clears the stamp on users', async () => {
    const id = await createPackage({ active: false });
    await addReferences(id);
    expect(await grantPackageRepository.deletePackageCascade(id)).toBe(true);
    expect(await grantPackageRepository.referenceCounts(id)).toEqual({
      redemptions: 0,
      invites: 0,
      partnerRules: 0,
      assignments: 0,
      users: 0,
    });
    expect(await User.countDocuments({ email: 'stamped@example.test' })).toBe(1);
  });
});
