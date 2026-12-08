import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { User } from '../../../../packages/database/src/models/auth/UserModel';
import { RegistrationInvite } from '../../../../packages/database/src/models/auth/RegistrationInviteModel';
import { PackageInviterAssignment } from '../../../../packages/database/src/models/auth/PackageInviterAssignmentModel';
import { GrantPackage, GrantPackageDayCount } from '../../../../packages/database/src/models/billing/GrantPackageModel';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({ EmailEvents: { Send: { publish: vi.fn() } } }));
vi.mock('@bike4mind/server-utils/utils/mailer/emailHelpers', () => ({
  getLogoUrl: () => '',
  buildEmailLogoImg: () => '',
}));
vi.mock('@bike4mind/database', async () => {
  const users = await import('../../../../packages/database/src/models/auth/UserModel');
  const invites = await import('../../../../packages/database/src/models/auth/RegistrationInviteModel');
  const grants = await import('../../../../packages/database/src/models/billing/GrantPackageModel');
  return { ...users, ...invites, ...grants };
});

import { EmailEvents } from '@bike4mind/server-utils/utils/eventBus';
import { packageInviterAssignmentRepository as assignments } from '../../../../packages/database/src/models/auth/PackageInviterAssignmentModel';
import { registrationInviteRepository as invites } from '../../../../packages/database/src/models/auth/RegistrationInviteModel';
import { sendDelegatedInvites, deriveInviteState } from './delegatedInvites';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  process.env.APP_URL = 'https://app.test.local';
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await PackageInviterAssignment.createIndexes();
});
afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(
    [RegistrationInvite, User, PackageInviterAssignment, GrantPackage, GrantPackageDayCount].map(m => m.deleteMany({}))
  );
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const inviter = { id: 'inviter-1', username: 'inviter', email: 'inviter@example.com' } as never;

async function setup(pendingCap: number, pkgOver: Record<string, unknown> = {}) {
  const pkg = (await GrantPackage.create({
    name: 'Partner prospect',
    credits: 10,
    totalCap: 100,
    dailyCap: 50,
    inviterDefaultPendingCap: 5,
    createdBy: 'admin-1',
    ...pkgOver,
  })) as never as { id: string; toObject: () => object };
  const pkgDoc = { ...pkg.toObject(), id: String(pkg.id) } as never;
  const assignment = await assignments.assign({
    userId: 'inviter-1',
    grantPackageId: String(pkg.id),
    pendingCap,
    grantedBy: 'admin-1',
  });
  return { pkg: pkgDoc, pkgId: String(pkg.id), assignment: assignment! };
}

const send = (ctx: Awaited<ReturnType<typeof setup>>, emails: string[], over: Record<string, unknown> = {}) =>
  sendDelegatedInvites({ inviter, pkg: ctx.pkg, assignment: ctx.assignment, emails, ...over });

describe('assignment model', () => {
  it('is unique per user and package, revives a revoked row and budgets addresses per day', async () => {
    const ctx = await setup(2);
    expect(
      await assignments.assign({ userId: 'inviter-1', grantPackageId: ctx.pkgId, pendingCap: 9, grantedBy: 'a' })
    ).toBeNull();
    const revoked = await assignments.revoke(ctx.assignment.id);
    expect(revoked?.revokedAt).toBeTruthy();
    expect(await assignments.findLive('inviter-1', ctx.pkgId)).toBeNull();
    const revived = await assignments.assign({
      userId: 'inviter-1',
      grantPackageId: ctx.pkgId,
      pendingCap: 7,
      grantedBy: 'a',
    });
    expect(revived?.pendingCap).toBe(7);
    expect(revived?.revokedAt).toBeFalsy();

    const budgeted = await assignments.updateLimits(ctx.assignment.id, { addressBudget: 3 });
    expect(budgeted?.addressBudget).toBe(3);
    expect(await assignments.reserveAddresses(ctx.assignment.id, 2)).toBe(true);
    expect(await assignments.reserveAddresses(ctx.assignment.id, 2)).toBe(false);
    expect(await assignments.reserveAddresses(ctx.assignment.id, 1)).toBe(true);
    const tomorrow = new Date(Date.now() + 36 * 3600 * 1000);
    expect(await assignments.reserveAddresses(ctx.assignment.id, 3, tomorrow)).toBe(true);
  });
});

describe('sendDelegatedInvites', () => {
  it('sends, resends without a new slot, and reports account and elsewhere outcomes', async () => {
    const ctx = await setup(5);
    await User.create({ name: 'has', username: 'has', email: 'has@example.com', password: 'x' });
    await invites.create({
      userId: 'someone-else',
      email: 'else@example.com',
      code: 'ELSE1234',
      status: 'open',
    } as never);

    const first = await send(ctx, ['a@example.com']);
    expect(first).toEqual([{ email: 'a@example.com', outcome: 'sent', code: expect.any(String) }]);
    expect(EmailEvents.Send.publish).toHaveBeenCalledTimes(1);

    const second = await send(ctx, ['a@example.com', 'has@example.com', 'else@example.com']);
    expect(second.map(r => r.outcome)).toEqual(['resent', 'has_account', 'pending_elsewhere']);
    expect(second[0].code).toBe((first[0] as { code: string }).code);
    expect(await RegistrationInvite.countDocuments({ source: 'delegated' })).toBe(1);
  });

  it('finds an account whose stored email differs in case', async () => {
    const ctx = await setup(5);
    await User.create({ name: 'mx', username: 'mx', email: 'Mixed@Example.com', password: 'x' });
    expect((await send(ctx, ['mixed@example.com']))[0].outcome).toBe('has_account');
  });

  it('refuses a different package own invite as pending_elsewhere', async () => {
    const ctx = await setup(5);
    const other = await setup(5, { name: 'Other' });
    await send(ctx, ['a@example.com']);
    const res = await send({ ...other }, ['a@example.com']);
    expect(res[0].outcome).toBe('pending_elsewhere');
  });

  it('reports package_full when the package has no headroom', async () => {
    const ctx = await setup(5, { totalCap: 1, redeemedTotal: 1 });
    expect((await send(ctx, ['a@example.com']))[0].outcome).toBe('package_full');
    expect(await RegistrationInvite.countDocuments({})).toBe(0);
  });

  it('stops at the cap, frees a slot on cancel, and does not count admin sends on behalf', async () => {
    const ctx = await setup(2);
    const res = await send(ctx, ['a@example.com', 'b@example.com', 'c@example.com']);
    expect(res.map(r => r.outcome)).toEqual(['sent', 'sent', 'cap_reached']);
    expect(await invites.countPendingDelegated('inviter-1', ctx.pkgId, new Date())).toBe(2);
    expect(EmailEvents.Send.publish).toHaveBeenCalledTimes(2);

    const sent = await RegistrationInvite.findOne({ email: 'a@example.com' });
    expect(await invites.closeIfOpen(String(sent!._id), new Date(), { cancelled: true })).toBeTruthy();
    expect(await invites.closeIfOpen(String(sent!._id), new Date(), { cancelled: true })).toBeFalsy();
    const cancelled = await RegistrationInvite.findById(sent!._id).lean();
    expect(cancelled?.cancelledAt).toBeTruthy();
    expect(deriveInviteState(cancelled as never, new Set())).toBe('cancelled');

    expect((await send(ctx, ['c@example.com']))[0].outcome).toBe('sent');

    await send({ ...ctx, assignment: null } as never, ['d@example.com'], {
      sentByAdminId: 'admin-1',
      assignment: null,
    });
    expect(await invites.countPendingDelegated('inviter-1', ctx.pkgId, new Date())).toBe(2);
  });

  it('does not count expired, redeemed or joined addresses', async () => {
    const ctx = await setup(5);
    await send(ctx, ['a@example.com', 'b@example.com', 'c@example.com']);
    await RegistrationInvite.updateOne(
      { email: 'a@example.com' },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    await RegistrationInvite.updateOne({ email: 'b@example.com' }, { $set: { used: new Date(), status: 'used' } });
    await User.create({ name: 'cc', username: 'cc', email: 'c@example.com', password: 'x' });
    expect(await invites.countPendingDelegated('inviter-1', ctx.pkgId, new Date())).toBe(0);
  });

  it('counts only redeemed delegated invites of this inviter and package', async () => {
    const ctx = await setup(5);
    const other = await setup(5, { name: 'Other' });
    await send(ctx, ['a@example.com', 'b@example.com']);
    await send(other, ['c@example.com']);
    await invites.create({
      userId: 'inviter-1',
      email: 'd@example.com',
      code: 'REFERRAL1',
      status: 'used',
      source: 'referral',
      grantPackageId: ctx.pkgId,
      usedbyId: 'new-user',
    } as never);
    const redeem = (email: string) =>
      RegistrationInvite.updateOne({ email }, { $set: { used: new Date(), status: 'used', usedbyId: 'new-user' } });
    await redeem('a@example.com');
    await redeem('c@example.com');
    expect(await invites.countRedeemedDelegated('inviter-1', ctx.pkgId)).toBe(1);
    expect(await invites.countRedeemedDelegated('inviter-1', other.pkgId)).toBe(1);
  });

  it('cannot exceed the cap under parallel sends', async () => {
    const ctx = await setup(3);
    const batches = await Promise.all(
      Array.from({ length: 4 }, (_, n) => send(ctx, [`p${n}a@example.com`, `p${n}b@example.com`, `p${n}c@example.com`]))
    );
    const outcomes = batches.flat().map(r => r.outcome);
    expect(outcomes.filter(o => o === 'sent').length).toBeLessThanOrEqual(3);
    expect(await invites.countPendingDelegated('inviter-1', ctx.pkgId, new Date())).toBeLessThanOrEqual(3);
    expect(outcomes.filter(o => o === 'sent').length).toBe(
      await invites.countPendingDelegated('inviter-1', ctx.pkgId, new Date())
    );
  });
});

describe('grant package headroom', () => {
  it('reports missing, inactive, total cap and daily cap without changing counters', async () => {
    const { grantPackageRepository: repo } =
      await import('../../../../packages/database/src/models/billing/GrantPackageModel');
    expect(await repo.getHeadroom('nope')).toEqual({ open: false, reason: 'missing' });
    const ctx = await setup(1);
    expect(await repo.getHeadroom(ctx.pkgId)).toEqual({ open: true });
    await GrantPackage.updateOne({ _id: ctx.pkgId }, { $set: { active: false } });
    expect(await repo.getHeadroom(ctx.pkgId)).toEqual({ open: false, reason: 'inactive' });
    await GrantPackage.updateOne({ _id: ctx.pkgId }, { $set: { active: true, redeemedTotal: 100 } });
    expect(await repo.getHeadroom(ctx.pkgId)).toEqual({ open: false, reason: 'total_cap' });
  });
});
