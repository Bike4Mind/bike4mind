import type { ClaimedAccountDeletionNotice } from '@bike4mind/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountPurgeAwaitingModerationError } from './accountPurgeAwaitingModeration';

const h = vi.hoisted(() => ({
  claimUser: vi.fn(),
  exists: vi.fn(),
  updateOne: vi.fn(),
  organizationExists: vi.fn(),
  classifyOwned: vi.fn(),
  deleteSoleOwned: vi.fn(),
  deletePersonalOrganizations: vi.fn(),
  hardDeleteUser: vi.fn(),
  purgeFiles: vi.fn(),
  purgeContent: vi.fn(),
  redactStripe: vi.fn(),
  endRealtimeConnections: vi.fn(),
  sendComplete: vi.fn(),
  noticeRecord: vi.fn(),
  noticeClaim: vi.fn<(idHash: string, dueBefore: Date) => Promise<ClaimedAccountDeletionNotice | null>>(),
  noticeMarkFailed: vi.fn(),
  noticeRemove: vi.fn(),
  recordAdminAction: vi.fn(),
  collections: vi.fn(),
  assertClassified: vi.fn(),
  findUnclassified: vi.fn(),
  advanceFence: vi.fn(),
  order: [] as string[],
}));
vi.mock('@bike4mind/database', () => ({
  User: {
    findOneAndUpdate: (...args: unknown[]) => ({ lean: () => h.claimUser(...args) }),
    exists: h.exists,
    updateOne: h.updateOne,
  },
  Organization: { exists: h.organizationExists, deleteMany: h.deletePersonalOrganizations },
  activityCounterFence: { advance: h.advanceFence },
  realtimeConnectionRepository: {},
  mongoose: { modelNames: () => ['Alpha', 'Beta'] },
  adminAuditLogRepository: { append: vi.fn() },
  ACCOUNT_DELETION_NOTICE_RETRY_DELAY_MS: 60 * 60 * 1000,
  accountDeletionNoticeRepository: {
    record: h.noticeRecord,
    claimDue: h.noticeClaim,
    markFailed: h.noticeMarkFailed,
    remove: h.noticeRemove,
  },
}));
vi.mock('../privacy/erasureHash', () => ({ erasureIdHash: (id: string) => `hash-${id}` }));
vi.mock('@bike4mind/services', () => ({
  authSessionService: { endRealtimeConnections: h.endRealtimeConnections },
  adminAuditService: { recordAdminAction: h.recordAdminAction },
}));
vi.mock('../services/hardDeleteUser', () => ({ hardDeleteUser: h.hardDeleteUser }));
vi.mock('./ownedOrganizations', () => ({
  classifyOwnedOrganizations: h.classifyOwned,
  deleteSoleOwnedOrganizations: h.deleteSoleOwned,
}));
vi.mock('./purgeAccountFiles', () => ({ purgeAccountFiles: h.purgeFiles }));
vi.mock('../billing/redactAccountStripeCustomer', () => ({ redactAccountStripeCustomer: h.redactStripe }));
vi.mock('./purgeAccountContent', () => ({ purgeAccountContent: h.purgeContent }));
vi.mock('./accountDeletionEmail', () => ({ sendAccountDeletionCompleteEmail: h.sendComplete }));
vi.mock('../utils/adminAudit', () => ({
  systemAuditActor: (name: string) => ({ kind: 'system', scope: 'platform', name, wasAdmin: false }),
}));

import { PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';
import { completeAccountDeletion, type ErasureRegistry } from './completeAccountDeletion';

const USER_ID = '665f1c2e8b3a4d0000000001';
const NOW = new Date('2026-11-04T00:00:00.000Z');
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const users = {
  delete: vi.fn(async () => {
    h.order.push('delete');
  }),
};
// Stands in for ../dataSubject/erasureRegistry.ts: classify, then plan; audit re-plans.
const erasureRegistry: ErasureRegistry = {
  assertReady: vi.fn(),
  async scope(_subject, assertLease) {
    h.assertClassified(['Alpha', 'Beta']);
    return h.collections(assertLease);
  },
  async erase(_subject, assertLease, stage) {
    await assertLease();
    h.order.push(`erase:${stage}`);
  },
  async audit() {
    const collections: { deleted: number; anonymized: number }[] = await h.collections();
    const remaining = collections.filter(collection => collection.deleted + collection.anonymized > 0);
    return { remaining, unclassified: h.findUnclassified() } as Awaited<ReturnType<ErasureRegistry['audit']>>;
  },
};
const complete = () => completeAccountDeletion(USER_ID, { logger: logger as never, now: NOW, erasureRegistry });
type HardDeleteContext = {
  assertInTransaction?: () => Promise<void>;
  recordInTransaction?: (target: unknown) => Promise<void>;
  afterDeleteInTransaction?: (session: never) => Promise<void>;
};
const deletedTarget = { name: 'Leaving User', username: 'leaving', email: 'leaving@example.com' };

const claimedNotice = (idHash: string): ClaimedAccountDeletionNotice => ({
  idHash,
  email: 'leaving@example.com',
  attempts: 0,
  nextAttemptAt: NOW,
  createdAt: NOW,
  leaseToken: 'notice-owner',
  leaseExpiresAt: new Date(NOW.getTime() + 60 * 60 * 1000),
});

beforeEach(() => {
  vi.resetAllMocks();
  h.order.length = 0;
  h.noticeClaim.mockImplementation(async idHash => claimedNotice(idHash));
  h.noticeMarkFailed.mockResolvedValue(1);
  h.exists.mockResolvedValue({ _id: USER_ID });
  h.claimUser.mockResolvedValue({ email: 'leaving@example.com' });
  h.organizationExists.mockResolvedValue(null);
  h.classifyOwned.mockResolvedValue({ shared: [], solo: [] });
  h.deleteSoleOwned.mockImplementation(async () => {
    h.order.push('orgs');
    return [];
  });
  h.purgeFiles.mockImplementation(async () => {
    h.order.push('files');
  });
  h.purgeContent.mockImplementation(async () => {
    h.order.push('content');
  });
  h.redactStripe.mockImplementation(async () => {
    h.order.push('stripe');
  });
  h.collections.mockResolvedValue([]);
  h.updateOne.mockResolvedValue({ matchedCount: 1 });
  h.findUnclassified.mockReturnValue([]);
  h.endRealtimeConnections.mockImplementation(async () => {
    h.order.push('realtime');
  });
  users.delete.mockImplementation(async () => {
    h.order.push('delete');
  });
  h.sendComplete.mockImplementation(async () => {
    h.order.push('email');
  });
  h.recordAdminAction.mockImplementation(async () => {
    h.order.push('audit');
  });
  h.hardDeleteUser.mockImplementation(
    async (_id: string, context: HardDeleteContext, commitDelete: (repository: typeof users) => Promise<unknown>) => {
      await context.assertInTransaction?.();
      const result = await commitDelete(users);
      await context.recordInTransaction?.(deletedTarget);
      await context.afterDeleteInTransaction?.(undefined as never);
      return { result, subscriptionCancellation: null };
    }
  );
});

describe('completeAccountDeletion', () => {
  it('skips a cancelled or not-yet-due account before claiming or deleting anything', async () => {
    h.exists.mockResolvedValueOnce(null);
    await expect(complete()).resolves.toEqual({ deleted: false, reason: 'not_due' });
    expect(h.claimUser).not.toHaveBeenCalled();
    expect(h.purgeFiles).not.toHaveBeenCalled();
    expect(h.hardDeleteUser).not.toHaveBeenCalled();
  });

  it('refuses the platform lakes system user before reading, claiming or purging anything, stamped or not', async () => {
    await expect(
      completeAccountDeletion(PLATFORM_LAKES_SYSTEM_USER_ID, { logger: logger as never, now: NOW, erasureRegistry })
    ).rejects.toThrow('never purged');
    expect(h.exists).not.toHaveBeenCalled();
    expect(h.claimUser).not.toHaveBeenCalled();
    expect(h.purgeFiles).not.toHaveBeenCalled();
    expect(h.purgeContent).not.toHaveBeenCalled();
    expect(h.deleteSoleOwned).not.toHaveBeenCalled();
    expect(h.hardDeleteUser).not.toHaveBeenCalled();
  });

  it('skips a missing user', async () => {
    h.exists.mockResolvedValue(null);
    await expect(complete()).resolves.toEqual({ deleted: false, reason: 'not_found' });
  });

  it('claims the irreversible phase atomically against cancellation', async () => {
    await complete();
    expect(h.claimUser).toHaveBeenCalledWith(
      {
        _id: USER_ID,
        'deletion.scheduledFor': { $lte: NOW },
        'deletion.purgeStartedAt': null,
        $or: [
          { 'accountDataExportLease.expiresAt': null },
          { 'accountDataExportLease.expiresAt': { $lte: expect.any(Date) } },
        ],
      },
      {
        $set: {
          'deletion.purgeStartedAt': expect.any(Date),
          'deletion.purgeLeaseId': expect.any(String),
          'deletion.purgeLeaseExpiresAt': expect.any(Date),
        },
      },
      {
        returnDocument: 'after',
        projection: {
          email: 1,
          previousEmails: 1,
          'deletion.source': 1,
          'deletion.requestedBy': 1,
          'deletion.erasureScope': 1,
        },
      }
    );
    expect(h.order).toEqual([
      'orgs',
      'files',
      'content',
      'stripe',
      'realtime',
      'erase:beforeDelete',
      'delete',
      'audit',
      'erase:afterDelete',
      'email',
    ]);
    expect(h.deletePersonalOrganizations).toHaveBeenCalledWith(
      { userId: USER_ID, personal: true },
      { hardDelete: true }
    );
  });

  it('reports busy, not not_due, and does no purge when the atomic claim is lost to a lease or export', async () => {
    h.claimUser.mockResolvedValue(null);
    await expect(complete()).resolves.toEqual({ deleted: false, reason: 'busy' });
    expect(h.purgeFiles).not.toHaveBeenCalled();
    expect(h.purgeContent).not.toHaveBeenCalled();
    expect(h.hardDeleteUser).not.toHaveBeenCalled();
  });

  it('reclaims an expired lease without resetting the irreversible start marker', async () => {
    h.claimUser.mockResolvedValueOnce(null).mockResolvedValueOnce({ email: 'leaving@example.com' });
    await expect(complete()).resolves.toEqual({ deleted: true });
    const [filter, update] = h.claimUser.mock.calls[1];
    expect(filter).toMatchObject({
      _id: USER_ID,
      'deletion.purgeStartedAt': { $ne: null },
      $and: [
        {
          $or: [
            { 'accountDataExportLease.expiresAt': null },
            { 'accountDataExportLease.expiresAt': { $lte: expect.any(Date) } },
          ],
        },
        {
          $or: [
            { 'deletion.purgeLeaseExpiresAt': null },
            { 'deletion.purgeLeaseExpiresAt': { $lte: expect.any(Date) } },
          ],
        },
      ],
    });
    expect(update).toEqual({
      $set: {
        'deletion.purgeLeaseId': expect.any(String),
        'deletion.purgeLeaseExpiresAt': expect.any(Date),
      },
    });
  });

  it.each(['files', 'content'])(
    'keeps the pending user and releases only its lease when %s purge fails',
    async step => {
      const purge = step === 'files' ? h.purgeFiles : h.purgeContent;
      purge.mockRejectedValueOnce(new Error('retryable purge failure'));
      await expect(complete()).rejects.toThrow('retryable purge failure');
      expect(users.delete).not.toHaveBeenCalled();
      expect(h.sendComplete).not.toHaveBeenCalled();
      expect(h.updateOne).toHaveBeenCalledWith(
        { _id: USER_ID, 'deletion.purgeLeaseId': expect.any(String) },
        { $unset: { 'deletion.purgeLeaseId': 1, 'deletion.purgeLeaseExpiresAt': 1 } }
      );
    }
  );

  it('redacts the Stripe customer after the content purge and keeps the account when that fails', async () => {
    h.redactStripe.mockRejectedValueOnce(new Error('stripe unavailable'));
    await expect(complete()).rejects.toThrow('stripe unavailable');
    expect(h.order).toEqual(['orgs', 'files', 'content']);
    expect(h.hardDeleteUser).not.toHaveBeenCalled();
    expect(h.updateOne).toHaveBeenCalledWith(
      { _id: USER_ID, 'deletion.purgeLeaseId': expect.any(String) },
      { $unset: { 'deletion.purgeLeaseId': 1, 'deletion.purgeLeaseExpiresAt': 1 } }
    );
    expect(h.redactStripe).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ logger, assertLease: expect.any(Function) })
    );
  });

  it('hands the Stripe step the purge lease check', async () => {
    await complete();
    const { assertLease } = h.redactStripe.mock.calls[0][1] as { assertLease: () => Promise<void> };
    h.exists.mockResolvedValue(null);
    await expect(assertLease()).rejects.toThrow('purge lease lost');
  });

  it('does not delete or email after losing its lease', async () => {
    h.exists.mockResolvedValueOnce({ _id: USER_ID }).mockResolvedValue(null);
    await expect(complete()).rejects.toThrow('purge lease lost');
    expect(h.hardDeleteUser).not.toHaveBeenCalled();
    expect(h.sendComplete).not.toHaveBeenCalled();
  });

  it('purges and claims nothing when the registry is not ready', async () => {
    vi.mocked(erasureRegistry.assertReady).mockImplementation(() => {
      throw new Error('registry invalid');
    });
    await expect(complete()).rejects.toThrow('registry invalid');
    expect(h.claimUser).not.toHaveBeenCalled();
    for (const purge of [h.deleteSoleOwned, h.purgeFiles, h.purgeContent, h.redactStripe, h.hardDeleteUser]) {
      expect(purge).not.toHaveBeenCalled();
    }
  });

  it('refuses an owner of an organization with other members before claiming the purge', async () => {
    h.classifyOwned.mockResolvedValue({ shared: [{ id: 'organization', name: 'Acme' }], solo: [] });
    await expect(complete()).rejects.toThrow('still owns an organization with other members');
    expect(h.claimUser).not.toHaveBeenCalled();
    expect(h.deleteSoleOwned).not.toHaveBeenCalled();
  });

  it('deletes sole-owner organizations after claiming the purge and before removing personal data', async () => {
    await complete();
    expect(h.order.slice(0, 3)).toEqual(['orgs', 'files', 'content']);
    expect(h.deleteSoleOwned).toHaveBeenCalledWith(USER_ID, expect.objectContaining({ logger }));
  });

  it('closes the activity counter fence after claiming the purge and before removing anything', async () => {
    await complete();
    expect(h.advanceFence).toHaveBeenCalledExactlyOnceWith(USER_ID);
    const [closed] = h.advanceFence.mock.invocationCallOrder;
    expect(closed).toBeGreaterThan(h.claimUser.mock.invocationCallOrder[0]);
    expect(closed).toBeLessThan(h.deleteSoleOwned.mock.invocationCallOrder[0]);
  });

  it('keeps the account for a retry when a sole-owner organization cannot be deleted', async () => {
    h.deleteSoleOwned.mockRejectedValue(new Error('org delete failed'));
    await expect(complete()).rejects.toThrow('org delete failed');
    expect(h.purgeFiles).not.toHaveBeenCalled();
    expect(users.delete).not.toHaveBeenCalled();
    expect(h.sendComplete).not.toHaveBeenCalled();
  });

  it('rechecks ownership in the final delete transaction', async () => {
    h.organizationExists.mockResolvedValue({ _id: 'organization' });
    await expect(complete()).rejects.toThrow('still owns an organization');
    expect(users.delete).not.toHaveBeenCalled();
    expect(h.sendComplete).not.toHaveBeenCalled();
  });

  it('fails closed on an ownership lookup error', async () => {
    h.classifyOwned.mockRejectedValue(new Error('ownership unavailable'));
    await expect(complete()).rejects.toThrow('ownership unavailable');
    expect(h.claimUser).not.toHaveBeenCalled();
  });

  it('defers, releasing its lease, when the account still owns a file awaiting moderation', async () => {
    h.purgeFiles.mockRejectedValue(new AccountPurgeAwaitingModerationError(['f1']));
    await expect(complete()).resolves.toEqual({ deleted: false, reason: 'awaiting_moderation' });
    expect(h.updateOne).toHaveBeenCalledWith(expect.objectContaining({ _id: USER_ID }), {
      $unset: { 'deletion.purgeLeaseId': 1, 'deletion.purgeLeaseExpiresAt': 1 },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('waiting for moderation'));
    expect(h.purgeContent).not.toHaveBeenCalled();
    expect(users.delete).not.toHaveBeenCalled();
    expect(h.sendComplete).not.toHaveBeenCalled();
  });

  it('preserves the original failure if releasing the lease also fails', async () => {
    h.purgeContent.mockRejectedValue(new Error('purge unavailable'));
    h.updateOne.mockRejectedValue(new Error('release unavailable'));
    await expect(complete()).rejects.toThrow('purge unavailable');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('release unavailable'));
  });

  it('emails only after completion and tolerates a delivery failure', async () => {
    h.sendComplete.mockRejectedValue(new Error('bus down'));
    await expect(complete()).resolves.toEqual({ deleted: true });
    expect(users.delete).toHaveBeenCalledWith(USER_ID);
    expect(h.sendComplete).toHaveBeenCalledWith('leaving@example.com');
    // The address stays in the outbox for the sweep's retry, and no log line carries it or the id.
    expect(h.noticeMarkFailed).toHaveBeenCalledWith(`hash-${USER_ID}`, 'notice-owner', expect.any(Date));
    expect(h.noticeRemove).not.toHaveBeenCalled();
    // Every argument, Errors by name and message, as the real Logger writes them.
    for (const arg of [...logger.warn.mock.calls, ...logger.error.mock.calls].flat()) {
      const text = arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg);
      expect(text).not.toContain('leaving@example.com');
      expect(text).not.toContain(USER_ID);
    }
  });

  it('records the notice inside the delete transaction and clears it after a successful send', async () => {
    h.noticeClaim.mockImplementation(async idHash => {
      h.order.push('claim');
      return claimedNotice(idHash);
    });
    h.noticeRecord.mockImplementation(async () => {
      h.order.push('notice');
    });
    h.hardDeleteUser.mockImplementation(async (_id: string, context: HardDeleteContext) => {
      await context.recordInTransaction?.(deletedTarget);
      h.order.push('committed');
      return { result: undefined, subscriptionCancellation: null };
    });
    await complete();
    expect(h.noticeRecord).toHaveBeenCalledWith({
      idHash: `hash-${USER_ID}`,
      email: 'leaving@example.com',
      now: expect.any(Date),
    });
    expect(h.order).toEqual([
      'orgs',
      'files',
      'content',
      'stripe',
      'realtime',
      'erase:beforeDelete',
      'notice',
      'audit',
      'committed',
      'claim',
      'email',
    ]);
    expect(h.noticeRemove).toHaveBeenCalledWith(`hash-${USER_ID}`, 'notice-owner');
  });

  it('sends no completion email without an address', async () => {
    h.claimUser.mockResolvedValue({ email: null });
    await expect(complete()).resolves.toEqual({ deleted: true });
    expect(h.sendComplete).not.toHaveBeenCalled();
    expect(h.noticeRecord).not.toHaveBeenCalled();
  });

  it('records the completed deletion in the admin audit log inside the delete transaction', async () => {
    await expect(complete()).resolves.toEqual({ deleted: true });
    expect(h.recordAdminAction).toHaveBeenCalledWith(
      {
        action: 'user.deletion.completed',
        actor: { kind: 'system', scope: 'platform', name: 'account-deletion-sweep', wasAdmin: false },
        target: { kind: 'user', id: USER_ID, displayName: 'Leaving User' },
        summary: expect.any(String),
        details: { initiatedBy: 'self' },
        context: { source: 'worker' },
      },
      expect.objectContaining({ logger })
    );
    expect(JSON.stringify(h.recordAdminAction.mock.calls[0][0])).not.toContain('leaving@example.com');
    expect(h.order.slice(-4)).toEqual(['delete', 'audit', 'erase:afterDelete', 'email']);
  });

  it('falls back to the user id when the deleted row is unreadable', async () => {
    h.hardDeleteUser.mockImplementation(
      async (_id: string, context: HardDeleteContext, commitDelete: (repository: typeof users) => Promise<unknown>) => {
        const result = await commitDelete(users);
        await context.recordInTransaction?.(null);
        await context.afterDeleteInTransaction?.(undefined as never);
        return { result, subscriptionCancellation: null };
      }
    );
    await expect(complete()).resolves.toEqual({ deleted: true });
    expect(h.recordAdminAction.mock.calls[0][0].target).toEqual({ kind: 'user', id: USER_ID, displayName: USER_ID });
  });

  it('fails the delete transaction when the strict audit write fails, keeping the account for a retry', async () => {
    h.recordAdminAction.mockRejectedValue(new Error('audit store down'));
    await expect(complete()).rejects.toThrow('audit store down');
    expect(h.sendComplete).not.toHaveBeenCalled();
    expect(h.updateOne).toHaveBeenCalledWith(
      { _id: USER_ID, 'deletion.purgeLeaseId': expect.any(String) },
      { $unset: { 'deletion.purgeLeaseId': 1, 'deletion.purgeLeaseExpiresAt': 1 } }
    );
  });

  it('writes no audit entry when the delete fails', async () => {
    h.purgeContent.mockRejectedValue(new Error('purge unavailable'));
    await expect(complete()).rejects.toThrow('purge unavailable');
    expect(h.recordAdminAction).not.toHaveBeenCalled();
  });
});

describe('completeAccountDeletion for an admin data subject erasure', () => {
  const SCOPE = [{ name: 'quests', deleted: 3, anonymized: 0 }];
  const REMAINING = [
    { name: 'quests', deleted: 1, anonymized: 0 },
    { name: 'logs', deleted: 0, anonymized: 2 },
  ];
  const NOT_REMAINING = { name: 'notes', deleted: 0, anonymized: 0 };
  const adminUser = (extra: Record<string, unknown> = {}) => ({
    email: 'leaving@example.com',
    deletion: { source: 'admin', requestedBy: 'admin-1', ...extra },
  });

  beforeEach(() => {
    h.claimUser.mockResolvedValue(adminUser());
    h.collections.mockImplementation(async () => {
      h.order.push('plan');
      return SCOPE;
    });
  });

  it('snapshots the scope before the purge and stores it under the lease', async () => {
    await expect(complete()).resolves.toEqual({ deleted: true });

    expect(h.order.slice(0, 5)).toEqual(['plan', 'orgs', 'files', 'content', 'stripe']);
    expect(h.collections.mock.calls[0]).toEqual([expect.any(Function)]);
    expect(h.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: USER_ID, 'deletion.purgeLeaseId': expect.any(String) }),
      { $set: { 'deletion.erasureScope': SCOPE } }
    );
  });

  it('does not plan again before the purge when the scope is already stored', async () => {
    const stored = [{ name: 'quests', deleted: 9, anonymized: 0 }];
    h.claimUser.mockResolvedValue(adminUser({ erasureScope: stored }));
    h.collections.mockResolvedValue([]);

    await complete();

    expect(h.order[0]).toBe('orgs');
    expect(h.collections).toHaveBeenCalledTimes(1);
    expect(h.collections.mock.calls[0]).toEqual([]);
    expect(h.updateOne).not.toHaveBeenCalled();
    const details = h.recordAdminAction.mock.calls[0][0].details;
    expect(details.scope).toEqual(stored);
  });

  it('deletes as the admin and records the scope in the in-transaction completion entry', async () => {
    await complete();

    expect(h.hardDeleteUser).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ deletedBy: 'admin-1', initiatedBy: 'admin' }),
      expect.any(Function)
    );
    expect(h.recordAdminAction.mock.calls[0][0]).toMatchObject({
      action: 'user.deletion.completed',
      details: { initiatedBy: 'admin', requestedBy: 'admin-1', scope: SCOPE },
    });
  });

  it('checks what still names the person after the delete and records only the leftovers', async () => {
    h.collections.mockImplementation(async (...args: unknown[]) => {
      h.order.push('plan');
      return args.length > 0 ? SCOPE : [...REMAINING, NOT_REMAINING];
    });

    await expect(complete()).resolves.toEqual({ deleted: true });

    expect(h.order.indexOf('plan', h.order.indexOf('delete'))).toBeGreaterThan(h.order.indexOf('delete'));
    const completed = h.recordAdminAction.mock.calls.find(([entry]) => entry.action === 'user.erasure.completed');
    expect(completed?.[0]).toMatchObject({
      target: { kind: 'user', id: USER_ID, displayName: USER_ID },
      details: { requestedBy: 'admin-1', remaining: REMAINING },
    });
  });

  it.each([
    [
      'the post-delete plan',
      () => h.collections.mockImplementationOnce(async () => SCOPE).mockRejectedValueOnce(new Error('plan down')),
    ],
    [
      'the post-delete audit',
      () => h.recordAdminAction.mockImplementationOnce(async () => {}).mockRejectedValueOnce(new Error('audit down')),
    ],
  ])('logs a failure of %s at error and still reports the deletion', async (_name, arrange) => {
    arrange();

    await expect(complete()).resolves.toEqual({ deleted: true });

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(USER_ID));
  });

  const nothingRemainsAfterDelete = () =>
    h.collections.mockImplementation(async (...args: unknown[]) => (args.length > 0 ? SCOPE : []));

  it('lists unclassified models in the completion record and says so in its summary', async () => {
    nothingRemainsAfterDelete();
    h.findUnclassified.mockReturnValue(['Mystery']);

    await complete();

    const completed = h.recordAdminAction.mock.calls.find(([entry]) => entry.action === 'user.erasure.completed');
    expect(completed?.[0].details).toMatchObject({ remaining: [], unclassified: ['Mystery'] });
    expect(completed?.[0].summary).toContain('1 unclassified model(s) were not checked');
  });

  it('records a clean completion with no unclassified models', async () => {
    nothingRemainsAfterDelete();
    await complete();

    const completed = h.recordAdminAction.mock.calls.find(([entry]) => entry.action === 'user.erasure.completed');
    expect(completed?.[0].details).toMatchObject({ unclassified: [] });
    expect(completed?.[0].summary).toContain('nothing outside the stated retentions');
  });

  it('names the erased person by id only in the in-transaction completion entry', async () => {
    await complete();

    const entry = h.recordAdminAction.mock.calls.find(([call]) => call.action === 'user.deletion.completed');
    expect(entry?.[0].target).toEqual({ kind: 'user', id: USER_ID, displayName: USER_ID });
  });

  it('asserts every model is classified before snapshotting the scope', async () => {
    await complete();

    expect(h.assertClassified).toHaveBeenCalledWith(['Alpha', 'Beta']);
    expect(h.assertClassified.mock.invocationCallOrder[0]).toBeLessThan(h.collections.mock.invocationCallOrder[0]);
  });

  it('purges nothing when a model is unclassified', async () => {
    h.assertClassified.mockImplementation(() => {
      throw new Error('unclassified model');
    });

    await expect(complete()).rejects.toThrow('unclassified model');
    expect(h.collections).not.toHaveBeenCalled();
    expect(h.purgeFiles).not.toHaveBeenCalled();
    expect(h.hardDeleteUser).not.toHaveBeenCalled();
  });

  it('throws before purging when the lease was lost while storing the scope snapshot', async () => {
    h.updateOne.mockResolvedValue({ matchedCount: 0 });

    await expect(complete()).rejects.toThrow('purge lease lost');
    expect(h.purgeFiles).not.toHaveBeenCalled();
    expect(h.hardDeleteUser).not.toHaveBeenCalled();
  });

  it('sends no completion email', async () => {
    await complete();

    expect(h.sendComplete).not.toHaveBeenCalled();
    expect(h.noticeRecord).not.toHaveBeenCalled();
  });

  it('keeps the self path emailing and planning nothing', async () => {
    h.claimUser.mockResolvedValue({ email: 'leaving@example.com', deletion: { source: 'self' } });

    await complete();

    expect(h.collections).not.toHaveBeenCalled();
    expect(h.sendComplete).toHaveBeenCalledWith('leaving@example.com');
    expect(h.hardDeleteUser).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ deletedBy: USER_ID, initiatedBy: 'self' }),
      expect.any(Function)
    );
  });
});
