import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { Logger } from '@bike4mind/observability';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  AdminAuditLogModel,
  McpConfirmationModel,
  mcpConfirmationRepository,
  Invite,
  Organization,
  OrgDomainClaim,
  orgDomainClaimRepository,
  PartnerSignupRule,
  User,
  userRepository,
  userApiKeyRepository,
} from '@bike4mind/database';
import { organizationRepository } from '@bike4mind/database/infra';
import { InviteType, ApiKeyScope, CreditHolderType, Permission } from '@bike4mind/common';
import { SubscriptionOwnerType, SubscriptionSource } from '../lib/subscriptions/types';
import { Subscription } from '../models/Subscription';
import { organizationService, userApiKeyService, authSessionService } from '@bike4mind/services';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';
const h = vi.hoisted(() => ({
  purgeFiles: vi.fn(),
  purgeContent: vi.fn(),
  sendComplete: vi.fn(),
  redactStripe: vi.fn(),
}));
vi.mock('../utils/config', () => ({ Config: { JWT_SECRET: 'test-jwt-secret' } }));
vi.mock('./purgeAccountFiles', async original => ({
  ...(await original<typeof import('./purgeAccountFiles')>()),
  purgeAccountFiles: h.purgeFiles,
}));
vi.mock('../billing/redactAccountStripeCustomer', () => ({ redactAccountStripeCustomer: h.redactStripe }));
vi.mock('./purgeAccountContent', async original => ({
  ...(await original<typeof import('./purgeAccountContent')>()),
  purgeAccountContent: h.purgeContent,
}));
vi.mock('./accountDeletionEmail', () => ({ sendAccountDeletionCompleteEmail: h.sendComplete }));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    organizationService: { ...actual.organizationService },
    authSessionService: { ...actual.authSessionService, endRealtimeConnections: vi.fn() },
  };
});
vi.mock('../services/hardDeleteUser', async () => {
  const { User: UserModel } = await import('@bike4mind/database');
  return {
    hardDeleteUser: async (
      id: string,
      context: { assertInTransaction: () => Promise<void>; recordInTransaction: () => Promise<void> },
      commit: (users: { delete: (userId: string) => Promise<unknown> }) => Promise<unknown>
    ) => {
      await context.assertInTransaction();
      await commit({ delete: userId => UserModel.deleteOne({ _id: userId }) });
      await context.recordInTransaction();
      return { result: id, subscriptionCancellation: null };
    },
  };
});
import { completeAccountDeletion, type ErasureRegistry } from './completeAccountDeletion';
import { SubjectErasureExecutor } from '../dataSubject/subjectErasureExecutor';
import { DATA_HOLDER_REGISTRY } from '../dataSubject/registry';
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: MongoMemoryReplSet;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const now = new Date();
beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await OrgDomainClaim.createIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
beforeEach(() => {
  vi.resetAllMocks();
});
async function seedUser() {
  const id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({
    _id: id,
    username: `purge-${id}`,
    email: `purge-${id}@example.test`,
    deletion: { requestedAt: new Date(now.getTime() - 86_400_000), scheduledFor: now, source: 'self' },
  });
  return String(id);
}
const erasureRegistry: ErasureRegistry = {
  assertReady: () => {},
  scope: async () => [],
  erase: async () => {},
  audit: async () => ({ remaining: [], unclassified: [] }),
};
const complete = (userId: string) => completeAccountDeletion(userId, { logger: logger as never, now, erasureRegistry });
describe('account deletion purge claims with Mongo', () => {
  it.each(['first', 'retry'] as const)('waits for an active export lease on the %s purge claim', async phase => {
    const userId = await seedUser();
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      {
        $set: {
          accountDataExportLease: { id: 'active-export', expiresAt: new Date(Date.now() + 60_000) },
          ...(phase === 'retry' ? { 'deletion.purgeStartedAt': new Date(Date.now() - 60_000) } : {}),
        },
      }
    );
    await expect(complete(userId)).resolves.toEqual({ deleted: false, reason: 'busy' });
    expect(h.purgeFiles).not.toHaveBeenCalled();
    expect(h.purgeContent).not.toHaveBeenCalled();
    expect(h.sendComplete).not.toHaveBeenCalled();
    expect(await User.exists({ _id: userId })).not.toBeNull();
    if (phase === 'first') {
      await User.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(userId) },
        { $unset: { accountDataExportLease: 1 } }
      );
    } else {
      await User.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(userId) },
        { $set: { 'accountDataExportLease.expiresAt': new Date(Date.now() - 1) } }
      );
    }
    await expect(complete(userId)).resolves.toEqual({ deleted: true });
    expect(h.purgeFiles).toHaveBeenCalledTimes(1);
    expect(h.sendComplete).toHaveBeenCalledTimes(1);
  });
  it('records the completed deletion in the admin audit log under a system actor', async () => {
    const userId = await seedUser();
    await expect(complete(userId)).resolves.toEqual({ deleted: true });
    const entries = await AdminAuditLogModel.find({ 'target.id': userId }).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: 'user.deletion.completed',
      category: 'account',
      severity: 'notice',
      actor: { kind: 'system', name: 'account-deletion-sweep' },
      target: { kind: 'user', id: userId },
      context: { source: 'worker' },
    });
  });
  it('deletes an organization the user owns alone, then deletes the user', async () => {
    const userId = await seedUser();
    const org = await Organization.create({ name: 'Solo', userId, personal: false });
    await expect(complete(userId)).resolves.toEqual({ deleted: true });
    expect(await Organization.exists({ _id: org.id })).toBeNull();
    expect(await Organization.exists({ _id: org.id }).setOptions({ includeDeleted: true } as never)).not.toBeNull();
    expect(await User.exists({ _id: userId })).toBeNull();
  });

  it('cancels only the admin grant of a sole-owner organization and leaves its Stripe row and other organizations alone', async () => {
    const userId = await seedUser();
    const org = await Organization.create({ name: 'Granted', userId, personal: false });
    const otherOrg = await Organization.create({
      name: 'Other',
      userId: new mongoose.Types.ObjectId().toString(),
    });
    const base = {
      ownerType: SubscriptionOwnerType.Organization,
      priceId: 'price_test',
      status: 'active',
      quantity: 1,
      periodStartsAt: new Date(),
      periodEndsAt: new Date(Date.now() + 86_400_000),
    };
    await Subscription.create({
      ...base,
      ownerId: String(org.id),
      subscriptionId: 'admin_grant_purge-test',
      source: SubscriptionSource.AdminGrant,
    });
    await Subscription.create({
      ...base,
      ownerId: String(otherOrg.id),
      subscriptionId: 'admin_grant_other-org',
      source: SubscriptionSource.AdminGrant,
    });
    await Subscription.create({
      ...base,
      ownerId: String(org.id),
      subscriptionId: 'sub_stripe_purge-test',
      source: SubscriptionSource.Stripe,
    });
    await expect(complete(userId)).resolves.toEqual({ deleted: true });
    expect(
      (await Subscription.findOne({ subscriptionId: 'admin_grant_purge-test' }).lean<{ status: string }>())!.status
    ).toBe('canceled');
    expect(
      (await Subscription.findOne({ subscriptionId: 'admin_grant_other-org' }).lean<{ status: string }>())!.status
    ).toBe('active');
    expect(
      (await Subscription.findOne({ subscriptionId: 'sub_stripe_purge-test' }).lean<{ status: string }>())!.status
    ).toBe('active');
  });
  it('deletes an organization whose only manager entry is the owner and clears partner rules pointing at it', async () => {
    const userId = await seedUser();
    const org = await Organization.create({ name: 'Solo', userId, personal: false, adminUserIds: [userId] });
    await PartnerSignupRule.collection.insertOne({ domain: 'solo.example.test', organizationId: String(org.id) });
    await expect(complete(userId)).resolves.toEqual({ deleted: true });
    expect(await Organization.exists({ _id: org.id })).toBeNull();
    expect(await PartnerSignupRule.collection.countDocuments({ organizationId: String(org.id) })).toBe(0);
  });
  it.each([
    [
      'a member row',
      (id: string) => ({ users: { userId: new mongoose.Types.ObjectId().toString(), permissions: ['read'] } }),
    ],
    ['a manager entry', (id: string) => ({ adminUserIds: new mongoose.Types.ObjectId().toString() })],
  ] as const)('leaves an organization that gains %s between the check and the delete', async (_label, push) => {
    const userId = await seedUser();
    const org = await Organization.create({ name: 'Racing', userId, personal: false });
    const original = organizationRepository.findById.bind(organizationRepository);
    vi.spyOn(organizationRepository, 'findById').mockImplementationOnce(async (id: string) => {
      await Organization.collection.updateOne({ _id: org._id }, { $push: push(id) as never });
      return original(id);
    });
    const { deleteSoleOwnedOrganizations } = await import('./ownedOrganizations');
    const deleted = await deleteSoleOwnedOrganizations(userId, { logger: logger as never });
    expect(deleted).toEqual([]);
    expect(await Organization.exists({ _id: org.id })).not.toBeNull();
    vi.restoreAllMocks();
  });
  it('clears references for an organization already deleted when a later one fails', async () => {
    const userId = await seedUser();
    const orgs = await Promise.all(['A', 'B'].map(name => Organization.create({ name, userId, personal: false })));
    for (const org of orgs) {
      await PartnerSignupRule.collection.insertOne({
        domain: `${org.id}.example.test`,
        organizationId: String(org.id),
      });
      await Invite.collection.insertOne({
        type: InviteType.Organization,
        documentId: String(org.id),
        remaining: 3,
        recipients: { pending: ['someone@example.test'], accepted: [], refused: [] },
      });
    }
    const realDelete = organizationService.deleteOrganization.bind(organizationService);
    let calls = 0;
    vi.spyOn(organizationService, 'deleteOrganization').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error('delete failed');
      return realDelete(...args);
    });
    const { deleteSoleOwnedOrganizations } = await import('./ownedOrganizations');
    await expect(deleteSoleOwnedOrganizations(userId, { logger: logger as never })).rejects.toThrow('delete failed');
    vi.restoreAllMocks();
    const survivorIds = new Set(
      (await Organization.find({ _id: { $in: orgs.map(o => o._id) } })).map(o => String(o.id))
    );
    expect(survivorIds.size).toBe(1);
    for (const org of orgs) {
      const rule = await PartnerSignupRule.collection.findOne({ domain: `${org.id}.example.test` });
      const invite = await Invite.collection.findOne({ documentId: String(org.id) });
      const removed = !survivorIds.has(String(org.id));
      expect(rule?.organizationId).toBe(removed ? null : String(org.id));
      expect(invite?.recipients.pending).toEqual(removed ? [] : ['someone@example.test']);
    }
  });
  it('refuses an owner of an organization with other members and keeps both the user and the organization', async () => {
    const userId = await seedUser();
    const org = await Organization.create({
      name: 'Shared',
      userId,
      personal: false,
      users: [{ userId: new mongoose.Types.ObjectId().toString(), permissions: [Permission.read] }],
    });
    await expect(complete(userId)).rejects.toThrow('still owns an organization with other members');
    expect(await Organization.exists({ _id: org.id })).not.toBeNull();
    expect(await User.exists({ _id: userId })).not.toBeNull();
    expect(h.purgeFiles).not.toHaveBeenCalled();
  });
  it('refuses before erasure an organization acquired after the start check, so erasure cannot orphan it', async () => {
    const userId = await seedUser();
    let orgId = '';
    // Purge content stands in for the window after the start check in which an ownership transfer lands.
    h.purgeContent.mockImplementation(async () => {
      orgId = (await Organization.create({ name: 'Transferred', userId, personal: false })).id;
    });
    const erase = vi.fn(async () => {
      await Organization.collection.updateMany({ userId }, { $set: { userId: '0'.repeat(24) } });
    });
    await expect(
      completeAccountDeletion(userId, { logger: logger as never, now, erasureRegistry: { ...erasureRegistry, erase } })
    ).rejects.toThrow(`user ${userId} still owns an organization`);
    expect(erase).not.toHaveBeenCalled();
    expect(await Organization.exists({ _id: orgId, userId })).not.toBeNull();
    expect(await User.exists({ _id: userId })).not.toBeNull();
  });
  it('admits one worker and skips a competing live claim', async () => {
    const userId = await seedUser();
    let unblock: (() => void) | undefined;
    let started: (() => void) | undefined;
    const claimed = new Promise<void>(resolve => {
      started = resolve;
    });
    const proceed = new Promise<void>(resolve => {
      unblock = resolve;
    });
    h.purgeFiles.mockImplementationOnce(async () => {
      started?.();
      await proceed;
    });
    const first = complete(userId);
    await claimed;
    await expect(complete(userId)).resolves.toEqual({ deleted: false, reason: 'busy' });
    expect(h.purgeFiles).toHaveBeenCalledTimes(1);
    unblock?.();
    await expect(first).resolves.toEqual({ deleted: true });
    expect(await User.exists({ _id: userId })).toBeNull();
  });
  it('retains the retryable user and newer lease when the Stripe phase loses ownership', async () => {
    const userId = await seedUser();
    const newerLease = 'newer-purge-worker';
    const newerExpiry = new Date(Date.now() + 60_000);
    h.redactStripe.mockImplementationOnce(
      async (_userId: string, { assertLease }: { assertLease: () => Promise<void> }) => {
        await User.updateOne(
          { _id: userId },
          {
            $set: {
              'deletion.purgeLeaseId': newerLease,
              'deletion.purgeLeaseExpiresAt': newerExpiry,
            },
          }
        );
        await assertLease();
      }
    );
    await expect(complete(userId)).rejects.toThrow('purge lease lost');
    const pending = await User.findById(userId).lean();
    expect(pending?.deletion?.purgeStartedAt).toBeInstanceOf(Date);
    expect(pending?.deletion?.purgeLeaseId).toBe(newerLease);
    expect(pending?.deletion?.purgeLeaseExpiresAt).toEqual(newerExpiry);
    expect(h.sendComplete).not.toHaveBeenCalled();
  });

  it('keeps irreversible state after a failed purge and resumes with a new lease', async () => {
    const userId = await seedUser();
    h.purgeContent.mockRejectedValueOnce(new Error('temporary storage failure'));
    await expect(complete(userId)).rejects.toThrow('temporary storage failure');
    const pending = await User.findById(userId).lean();
    expect(pending?.deletion?.purgeStartedAt).toBeInstanceOf(Date);
    expect(pending?.deletion?.purgeLeaseId).toBeUndefined();
    expect(pending?.deletion?.purgeLeaseExpiresAt).toBeUndefined();
    expect(h.sendComplete).not.toHaveBeenCalled();
    h.purgeFiles.mockImplementationOnce(async () => {
      expect((await User.findById(userId).lean())?.deletion?.purgeStartedAt).toEqual(pending?.deletion?.purgeStartedAt);
    });
    await expect(complete(userId)).resolves.toEqual({ deleted: true });
    expect(h.purgeContent).toHaveBeenCalledTimes(2);
    expect(h.sendComplete).toHaveBeenCalledTimes(1);
  });
  it('reclaims an abandoned expired lease without changing the first purge time', async () => {
    const userId = await seedUser();
    const startedAt = new Date(now.getTime() - 3_600_000);
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          'deletion.purgeStartedAt': startedAt,
          'deletion.purgeLeaseId': 'abandoned-worker',
          'deletion.purgeLeaseExpiresAt': new Date(now.getTime() - 1),
        },
      }
    );
    h.purgeFiles.mockImplementationOnce(async () => {
      const pending = await User.findById(userId).lean();
      expect(pending?.deletion?.purgeStartedAt).toEqual(startedAt);
      expect(pending?.deletion?.purgeLeaseId).not.toBe('abandoned-worker');
    });
    await expect(complete(userId)).resolves.toEqual({ deleted: true });
  });
});

describe('domain claims share organization deletion transactions', () => {
  it('rolls back claim deletion and preserves retry through account erasure', async () => {
    const userId = await seedUser();
    const org = await Organization.create({ name: 'Claim rollback', userId, personal: false });
    const organizationId = String(org.id);
    const domain = `${organizationId}.example.test`;
    await orgDomainClaimRepository.create({
      organizationId,
      domain,
      status: 'verified',
      verificationToken: 'local-test-verifier',
      verifiedAt: new Date(),
      policy: 'off',
      createdBy: userId,
    });
    const deletionLogger = new Logger({ metadata: { service: 'domainDeletionTest' } });
    const remove = async () => {
      const { deleteSoleOwnedOrganizations } = await import('./ownedOrganizations');
      await deleteSoleOwnedOrganizations(userId, { logger: deletionLogger });
    };
    const deleteClaims = orgDomainClaimRepository.deleteByOrganization.bind(orgDomainClaimRepository);
    const failure = vi.spyOn(orgDomainClaimRepository, 'deleteByOrganization').mockImplementationOnce(async id => {
      await deleteClaims(id);
      throw new Error('claim cleanup interrupted');
    });
    try {
      await expect(remove()).rejects.toThrow('claim cleanup interrupted');
      expect(await Organization.findById(org.id)).not.toBeNull();
      expect(await OrgDomainClaim.countDocuments({ organizationId })).toBe(1);
      expect(await User.exists({ _id: userId })).not.toBeNull();
    } finally {
      failure.mockRestore();
    }

    await remove();
    expect(await Organization.findById(org.id)).toBeNull();
    expect(await OrgDomainClaim.countDocuments({ organizationId })).toBe(0);
    await expect(
      orgDomainClaimRepository.create({
        organizationId: new mongoose.Types.ObjectId().toString(),
        domain,
        status: 'verified',
        verificationToken: 'new-local-test-verifier',
        verifiedAt: new Date(),
        policy: 'off',
        createdBy: null,
      })
    ).resolves.toBeTruthy();
  });
});

it('rolls sole-owner org key retirement back with failed domain cleanup, then tears down only after commit', async () => {
  const userId = await seedUser();
  const org = await Organization.create({ name: 'Solo key rollback', userId, personal: false });
  const organizationId = String(org.id);
  const serviceAccount = await userApiKeyService.getOrCreateOrgServiceAccount(
    { id: organizationId, name: org.name },
    { db: { users: userRepository, organizations: organizationRepository } }
  );
  const created = await userApiKeyService.createUserApiKey(
    serviceAccount.id,
    {
      name: 'Solo service',
      scopes: [ApiKeyScope.AI_CHAT],
      metadata: { createdFrom: 'dashboard' },
      billingOwnerType: CreditHolderType.Organization,
      organizationId,
      orgOwned: { createdByUserId: userId },
    },
    { db: { userApiKeys: userApiKeyRepository, agents: { findById: async () => null } }, trust: { status: 'trusted' } }
  );
  await OrgDomainClaim.create({
    organizationId,
    domain: 'solo-key-rollback.example.test',
    status: 'pending',
    verificationToken: 'local-test',
    policy: 'off',
    createdBy: userId,
  });
  const { deleteSoleOwnedOrganizations } = await import('./ownedOrganizations');
  const deleteClaims = orgDomainClaimRepository.deleteByOrganization.bind(orgDomainClaimRepository);
  const failure = vi.spyOn(orgDomainClaimRepository, 'deleteByOrganization').mockImplementationOnce(async id => {
    await deleteClaims(id);
    throw new Error('key claim cleanup interrupted');
  });
  const deletionLogger = new Logger({ metadata: { service: 'solo-key-deletion-test' } });
  try {
    await expect(deleteSoleOwnedOrganizations(userId, { logger: deletionLogger })).rejects.toThrow(
      'key claim cleanup interrupted'
    );
    expect(await Organization.exists({ _id: org.id })).not.toBeNull();
    expect(
      (await userApiKeyService.validateUserApiKey(created.key, { db: { userApiKeys: userApiKeyRepository } })).isValid
    ).toBe(true);
    expect((await userRepository.findById(serviceAccount.id))?.serviceAccountRetiredAt).toBeUndefined();
    expect(await OrgDomainClaim.countDocuments({ organizationId })).toBe(1);
    expect(authSessionService.endRealtimeConnections).not.toHaveBeenCalled();
  } finally {
    failure.mockRestore();
  }
  await deleteSoleOwnedOrganizations(userId, { logger: deletionLogger });
  expect(
    (await userApiKeyService.validateUserApiKey(created.key, { db: { userApiKeys: userApiKeyRepository } })).isValid
  ).toBe(false);
  expect((await userRepository.findById(serviceAccount.id))?.serviceAccountRetiredAt).toBeInstanceOf(Date);
  expect(await OrgDomainClaim.countDocuments({ organizationId })).toBe(0);
  expect(authSessionService.endRealtimeConnections).toHaveBeenCalledWith(
    { apiKeyId: created.id },
    expect.objectContaining({ db: expect.anything() })
  );
});

describe('confirmation admission versus the actual account purge claim', () => {
  const confirmationRegistry: ErasureRegistry = {
    ...erasureRegistry,
    async erase(subject, assertLease, stage) {
      if (stage !== 'beforeDelete') return;
      await new SubjectErasureExecutor(subject, assertLease, {
        McpConfirmation: DATA_HOLDER_REGISTRY.McpConfirmation,
      }).run();
    },
  };
  const createConfirmation = (userId: string) =>
    mcpConfirmationRepository.create({
      userId,
      credentialKeyId: 'key-1',
      operation: 'updateSettings',
      publicId: 'pg1',
      frozen: { params: { patch: { visibility: 'public' }, private_note: 'private frozen data' } },
      summary: { title: 'Private draft', to: 'public' },
    });
  const purge = (userId: string) =>
    completeAccountDeletion(userId, {
      logger: logger as never,
      now,
      erasureRegistry: confirmationRegistry,
    });

  it('rejects an already-admitted request resumed after beforeDelete and final User deletion', async () => {
    const userId = await seedUser();
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    // The route already checked credential/page state; hold only before the repository admission.
    const late = (async () => {
      await gate;
      return createConfirmation(userId);
    })();
    try {
      await expect(purge(userId)).resolves.toEqual({ deleted: true });
      expect(await User.exists({ _id: userId })).toBeNull();
      release();
      await expect(late).rejects.toThrow('The account is unavailable');
      expect(await McpConfirmationModel.countDocuments({ userId })).toBe(0);
    } finally {
      release();
      await Promise.allSettled([late]);
    }
  });

  it('erases a confirmation committed first and refuses any later creator', async () => {
    const userId = await seedUser();
    await createConfirmation(userId);
    expect(await McpConfirmationModel.countDocuments({ userId })).toBe(1);
    await expect(purge(userId)).resolves.toEqual({ deleted: true });
    expect(await User.exists({ _id: userId })).toBeNull();
    expect(await McpConfirmationModel.countDocuments({ userId })).toBe(0);
    await expect(createConfirmation(userId)).rejects.toThrow('The account is unavailable');
    expect(await McpConfirmationModel.countDocuments({ userId })).toBe(0);
  });
});
