import { randomUUID } from 'node:crypto';
import {
  ADMIN_ERASURE_COMPLETED_ACTION,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  type AdminErasureCollection,
  type IUserDeletion,
} from '@bike4mind/common';
import {
  Organization,
  User,
  accountDeletionNoticeRepository,
  activityCounterFence,
  adminAuditLogRepository,
  realtimeConnectionRepository,
  type mongoose,
} from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { adminAuditService, authSessionService } from '@bike4mind/services';
import { redactAccountStripeCustomer } from '../billing/redactAccountStripeCustomer';
import { resolveAccountDataSubject } from '../dataSubject/accountSubject';
import type { AccountDataSubject, DataSubject } from '../dataSubject/dataSubject';
import { erasureIdHash } from '../privacy/erasureHash';
import { hardDeleteUser } from '../services/hardDeleteUser';
import { systemAuditActor } from '../utils/adminAudit';
import { sendPendingDeletionNotice } from './accountDeletionNotice';
import { classifyOwnedOrganizations, deleteSoleOwnedOrganizations } from './ownedOrganizations';
import { purgeAccountContent } from './purgeAccountContent';
import { AccountPurgeAwaitingModerationError } from './accountPurgeAwaitingModeration';
import { purgeAccountFiles } from './purgeAccountFiles';

type DeletionLogger = Pick<Logger, 'info' | 'warn' | 'error'>;
/**
 * `busy`: due, but another purge or a data export holds the account's lease; retry later.
 * `awaiting_moderation`: the account still owns a file whose moderation verdict is due; a later run
 * retries, and the overdue-request alarm (infra/alarms.ts accountDeletionDeadline) catches one stuck too long.
 */
export type AccountDeletionSkipReason = 'not_due' | 'not_found' | 'busy' | 'awaiting_moderation';
export type AccountDeletionCompletion = { deleted: true } | { deleted: false; reason: AccountDeletionSkipReason };

export type ErasureSubject = DataSubject;
/** `beforeDelete` holds back the references `hardDeleteUser` still reads (an organization's owner); `afterDelete` writes only those. */
export type ErasureStage = 'beforeDelete' | 'afterDelete';

/**
 * The data holder registry's view of one person, for an admin data subject erasure. Callers pass
 * in the registry (../dataSubject/erasureRegistry.ts).
 */
export type ErasureRegistry = {
  /** Throws when a contributed entry is malformed. Called before the claim so a bad registry purges nothing. */
  assertReady(): void;
  /** What an erasure of the subject covers, per collection. Throws when a registered model is unclassified. */
  scope(subject: ErasureSubject, assertLease: () => Promise<void>): Promise<AdminErasureCollection[]>;
  /** Deletes, anonymizes or detaches every row the registry finds naming the subject, or one stage of them. Idempotent. */
  erase(
    subject: ErasureSubject,
    assertLease: () => Promise<void>,
    stage?: ErasureStage,
    session?: mongoose.ClientSession
  ): Promise<void>;
  /** After the purge: what still names the subject outside the stated retentions, and the models not checked. */
  audit(subject: ErasureSubject): Promise<{ remaining: AdminErasureCollection[]; unclassified: string[] }>;
};

// Longer than the hosted sweep's ten-minute timeout and no shorter than the erasure queue consumer's
// fifteen (infra/queues.ts), whose redelivery after sixteen can then reclaim it. An abandoned
// invocation becomes resumable, while the permanent purgeStartedAt marker keeps cancellation closed
// after any data was removed.
const PURGE_LEASE_MS = 15 * 60 * 1000;
type ClaimedUser = {
  email?: string | null;
  previousEmails?: string[];
  deletion?: Pick<IUserDeletion, 'source' | 'requestedBy' | 'erasureScope'>;
};

const dueFilter = (userId: string, now: Date) => ({ _id: userId, 'deletion.scheduledFor': { $lte: now } });

const assertNoSharedOrganizations = async (userId: string): Promise<void> => {
  if ((await classifyOwnedOrganizations(userId)).shared.length > 0) {
    throw new Error(`Account deletion refused: user ${userId} still owns an organization with other members`);
  }
};

const assertNoOwnedOrganizations = async (userId: string): Promise<void> => {
  if (await Organization.exists({ userId, deletedAt: null, personal: { $ne: true } })) {
    throw new Error(`Account deletion refused: user ${userId} still owns an organization`);
  }
};

async function claimPurge(userId: string, now: Date, leaseId: string) {
  const lease = {
    'deletion.purgeLeaseId': leaseId,
    'deletion.purgeLeaseExpiresAt': new Date(Date.now() + PURGE_LEASE_MS),
  };
  const projection = {
    email: 1,
    previousEmails: 1,
    'deletion.source': 1,
    'deletion.requestedBy': 1,
    'deletion.erasureScope': 1,
  };
  const noLiveExport = {
    $or: [{ 'accountDataExportLease.expiresAt': null }, { 'accountDataExportLease.expiresAt': { $lte: new Date() } }],
  };
  const firstClaim = await User.findOneAndUpdate(
    { ...dueFilter(userId, now), 'deletion.purgeStartedAt': null, ...noLiveExport },
    { $set: { ...lease, 'deletion.purgeStartedAt': new Date() } },
    { returnDocument: 'after', projection }
  ).lean<ClaimedUser>();
  if (firstClaim) return firstClaim;

  // A retry updates only the lease: the first irreversible attempt remains recorded permanently.
  return User.findOneAndUpdate(
    {
      ...dueFilter(userId, now),
      'deletion.purgeStartedAt': { $ne: null },
      $and: [
        noLiveExport,
        { $or: [{ 'deletion.purgeLeaseExpiresAt': null }, { 'deletion.purgeLeaseExpiresAt': { $lte: new Date() } }] },
      ],
    },
    { $set: lease },
    { returnDocument: 'after', projection }
  ).lean<ClaimedUser>();
}

/**
 * Claim the irreversible phase atomically against cancellation, remove personal data while the
 * pending user row remains the retry record, then delete that row through the shared admin path.
 * Every purge step is idempotent. A failed step releases this invocation's lease, keeps the account
 * locked, and is retried by the next sweep; a live competing lease is skipped.
 */
export async function completeAccountDeletion(
  userId: string,
  {
    logger,
    erasureRegistry,
    now = new Date(),
  }: { logger: DeletionLogger; erasureRegistry: ErasureRegistry; now?: Date }
): Promise<AccountDeletionCompletion> {
  // The purge deletes the principal's files, memory and the platform-lake spend ledger it owns.
  if (String(userId) === PLATFORM_LAKES_SYSTEM_USER_ID) {
    throw new Error('Account deletion refused: the platform lakes system user is never purged');
  }
  if (!(await User.exists(dueFilter(userId, now)))) {
    return { deleted: false, reason: (await User.exists({ _id: userId })) ? 'not_due' : 'not_found' };
  }
  erasureRegistry.assertReady();
  await assertNoSharedOrganizations(userId);
  const leaseId = randomUUID();
  const user = await claimPurge(userId, now, leaseId);
  if (!user) return { deleted: false, reason: 'busy' };

  const leaseFilter = { ...dueFilter(userId, now), 'deletion.purgeLeaseId': leaseId };
  const assertLease = async () => {
    if (!(await User.exists({ ...leaseFilter, 'deletion.purgeLeaseExpiresAt': { $gt: new Date() } }))) {
      throw new Error(`Account deletion purge lease lost for user ${userId}`);
    }
  };

  const erasure = user.deletion?.source === 'admin' ? { requestedBy: user.deletion.requestedBy ?? null } : null;
  const subject = await resolveAccountDataSubject({
    id: userId,
    email: user.email,
    previousEmails: user.previousEmails,
  });

  let deleteCommitted = false;
  try {
    // On every claim: an earlier attempt may have stopped between storing its marker and this write.
    await activityCounterFence.advance(userId);
    // Snapshot once: a retry after a partial purge would count less, and the record must describe it all.
    let scope = user.deletion?.erasureScope;
    if (erasure && !scope) {
      scope = await erasureRegistry.scope(subject, assertLease);
      const stored = await User.updateOne(leaseFilter, { $set: { 'deletion.erasureScope': scope } });
      if (stored.matchedCount === 0) throw new Error(`Account deletion purge lease lost for user ${userId}`);
    }
    await deleteSoleOwnedOrganizations(userId, { logger, assertLease });
    await purgeAccountFiles(userId, { logger, assertLease });
    await purgeAccountContent(userId, { logger, assertLease });
    // Before the user row goes: the customer ID lives on it, so only this phase can retry the redaction.
    await redactAccountStripeCustomer(userId, { logger, assertLease });
    await assertLease();
    await authSessionService.endRealtimeConnections(
      { userId },
      { db: { realtimeConnections: realtimeConnectionRepository } }
    );
    await assertNoOwnedOrganizations(userId);
    await erasureRegistry.erase(subject, assertLease, 'beforeDelete');
    await hardDeleteUser(
      userId,
      {
        deletedBy: erasure?.requestedBy ?? userId,
        initiatedBy: erasure ? 'admin' : 'self',
        logger,
        assertInTransaction: async () => {
          await assertLease();
          await assertNoOwnedOrganizations(userId);
        },
        // Keep billing references until hardDeleteUser has captured every customer ID. Remove
        // personal workspace rows atomically with the final user deletion, never during a retry.
        // The admin audit entry commits with the delete, as the admin delete route's does.
        recordInTransaction: async target => {
          await Organization.deleteMany({ userId, personal: true }, { hardDelete: true });
          // The address is unreadable once the row is gone, so the confirmation's outbox commits with the delete.
          if (!erasure && user.email) {
            await accountDeletionNoticeRepository.record({
              idHash: erasureIdHash(userId),
              email: user.email,
              now: new Date(),
            });
          }
          await adminAuditService.recordAdminAction(
            {
              action: 'user.deletion.completed',
              actor: systemAuditActor('account-deletion-sweep'),
              // An erasure's record outlives the person, so it names them by id only.
              target: {
                kind: 'user',
                id: userId,
                displayName: erasure ? userId : target?.name || target?.username || userId,
              },
              summary: erasure
                ? 'deleted the user for a data subject erasure an admin requested'
                : 'deleted the user at their own request once the deletion grace period ended',
              details: erasure
                ? { initiatedBy: 'admin', requestedBy: erasure.requestedBy, scope }
                : { initiatedBy: 'self' },
              context: { source: 'worker' },
            },
            { db: { adminAuditLog: adminAuditLogRepository }, logger }
          );
        },
        afterDeleteInTransaction: session => erasureRegistry.erase(subject, async () => {}, 'afterDelete', session),
        onDeleteCommitted: () => {
          deleteCommitted = true;
        },
      },
      users => users.delete(userId)
    );
  } catch (error) {
    if (deleteCommitted) {
      throw error;
    }
    try {
      await User.updateOne(
        { _id: userId, 'deletion.purgeLeaseId': leaseId },
        { $unset: { 'deletion.purgeLeaseId': 1, 'deletion.purgeLeaseExpiresAt': 1 } }
      );
    } catch (releaseError) {
      logger.error(`Failed to release account deletion lease for user ${userId}: ${String(releaseError)}`);
    }
    if (error instanceof AccountPurgeAwaitingModerationError) {
      logger.warn(`[AccountDeletion] Deferred user ${userId}: ${error.message}`);
      return { deleted: false, reason: 'awaiting_moderation' };
    }
    throw error;
  }

  if (erasure) {
    logger.info(`[AccountDeletion] Deleted user ${userId} for an admin data subject erasure`);
    await recordErasureCompleted(subject, erasure.requestedBy, erasureRegistry, logger);
    // No email: the person did not ask for this, and the admin who did tells them through their own channel.
    return { deleted: true };
  }
  logger.info(`[AccountDeletion] Deleted user ${userId} whose deletion grace period ended`);
  if (user.email) await sendPendingDeletionNotice(erasureIdHash(userId), { logger });
  return { deleted: true };
}

/**
 * After the user row is gone, what the data holder registry still finds naming the person and does not
 * keep for a stated reason. Counts only. The user is already deleted, so a failure here is logged at
 * error and never thrown: a retry could not find the user, and `user.deletion.completed` already holds
 * the scope.
 */
async function recordErasureCompleted(
  subject: AccountDataSubject,
  requestedBy: string | null,
  erasureRegistry: ErasureRegistry,
  logger: DeletionLogger
): Promise<void> {
  try {
    const { remaining, unclassified } = await erasureRegistry.audit(subject);
    const clean = remaining.length === 0 && unclassified.length === 0;
    await adminAuditService.recordAdminAction(
      {
        action: ADMIN_ERASURE_COMPLETED_ACTION,
        actor: systemAuditActor('account-deletion-sweep'),
        target: { kind: 'user', id: subject.userId, displayName: subject.userId },
        summary: clean
          ? 'completed a data subject erasure; nothing outside the stated retentions still names the user'
          : `completed a data subject erasure; ${remaining.length} collection(s) still name the user and ` +
            `${unclassified.length} unclassified model(s) were not checked`,
        details: { requestedBy, remaining, unclassified },
        context: { source: 'worker' },
      },
      { db: { adminAuditLog: adminAuditLogRepository }, logger }
    );
  } catch (error) {
    logger.error(`Failed to record the erasure check for deleted user ${subject.userId}: ${String(error)}`);
  }
}
