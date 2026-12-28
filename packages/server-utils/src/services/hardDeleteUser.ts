import {
  activityCounterFence,
  deleteFeedbackAiForUser,
  deleteOrgAlertsForUser,
  eraseOrganizationRetentionForUser,
  FeedbackNoteModel,
  erasureRecordRepository,
  userRepository,
  withTransaction,
  type mongoose,
} from '@bike4mind/database';
import { PLATFORM_LAKES_SYSTEM_USER_ID, type IUserDocument, type IUserRepository } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { pseudonymizeUserId } from '../analytics/pseudonymize';
import { accountDataSubject } from '../dataSubject/dataSubject';
import { infraHolders } from '../dataSubject/registry/infra';
import { SubjectErasureExecutor } from '../dataSubject/subjectErasureExecutor';
import { erasureIdHash, erasureKeyId, erasurePseudonym } from '../privacy/erasureHash';
import { emitBillingEvent } from '../analytics/signupEvents';
import { wholeDaysBetween } from '../analytics/billingEventDetails';
import { resolveUserType } from '../analytics/resolveUserType';
import {
  cancelAccountSubscriptions,
  SINGLE_USER_CANCEL_BUDGET_MS,
  NO_SUBSCRIPTIONS_CANCELED,
  readAccountSubscriptionCustomerIds,
  type AccountSubscriptionCancellation,
} from '../billing/cancelAccountSubscriptions';
import { purgeDeletedUserData, readUserIntegrationGrants, type UserIntegrationGrants } from './purgeDeletedUserData';

export type HardDeleteInitiator = 'admin' | 'self';

export type HardDeleteContext = {
  /** Who the purge records as the deleter: the admin's id, or the user's own for a self-serve deletion. */
  deletedBy: string;
  /** Whose request this was, for the account_deleted analytics event. */
  initiatedBy: HardDeleteInitiator;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  /**
   * Runs inside the delete's transaction before the row goes; a throw aborts the delete. The admin path
   * also runs it just before its subscription cancel, which cannot roll back.
   */
  assertInTransaction?: () => Promise<void>;
  /** Database-only cleanup after User removal, committed with the same transaction. */
  afterDeleteInTransaction?: (session: mongoose.ClientSession) => Promise<void>;
  /** Runs inside the delete's transaction after the row goes, so an audit entry commits or rolls back with it. */
  recordInTransaction?: (target: IUserDocument | null, cancellation: AccountSubscriptionCancellation) => Promise<void>;
  /** The delete's transaction committed; anything that throws after this ran post-commit work only. */
  onDeleteCommitted?: () => void;
};

/**
 * The account's own churn, for Overwatch: to the host, and to the product the user came through.
 * The occurrence is the pseudonym, never the raw id, which an eventId is sent verbatim beside.
 * Never throws: it runs in a `finally`, where a throw would replace the caller's own error.
 */
async function emitAccountDeleted(account: IUserDocument | null, initiatedBy: HardDeleteInitiator): Promise<void> {
  if (!account) return;
  try {
    const daysSinceSignup = wholeDaysBetween(account.createdAt, new Date());
    await emitBillingEvent({
      user: account,
      event: 'account_deleted',
      occurrence: pseudonymizeUserId(account.id),
      metadata: {
        initiatedBy,
        wasSubscriber:
          resolveUserType({ level: account.level, subscribedUntil: account.subscribedUntil }) === 'subscriber',
        ...(daysSinceSignup !== undefined && { daysSinceSignup }),
      },
    });
  } catch {
    Logger.warn('[b4m-analytics] account_deleted not sent');
  }
}

/**
 * The one hard-delete path for a user, run by the account deletion purge
 * (packages/server-utils/src/users/completeAccountDeletion.ts), which self-serve deletion, admin data
 * subject erasure and the admin Delete action (apps/client/server/admin/deleteUserAsAdmin.ts) all reach.
 * `deletePersonaAccount` (apps/client/server/personas/personaAccounts.ts) also calls it directly.
 *
 * `commitDelete` runs the caller's own delete (its authorization and notifications) with a users
 * repository whose `delete` captures integration grants and billing references, then deletes the row
 * in a transaction with the context hooks, writing the hash-only ErasureRecord in that same
 * transaction (server/users/reapplyErasure.ts repeats the erasure from it after a restore). Admin
 * subscription cancellation precedes the delete; a cancellable self-serve purge defers cancellation
 * until its guarded delete commits. The purge and the account_deleted event run in a `finally`: a
 * throw after the commit (a failed notification) must not skip them, because a retry would find no
 * row and nothing would run them again.
 */
export async function hardDeleteUser<T>(
  userId: string,
  context: HardDeleteContext,
  commitDelete: (users: IUserRepository) => Promise<T>
): Promise<{ result: T; subscriptionCancellation: AccountSubscriptionCancellation | null }> {
  if (userId === PLATFORM_LAKES_SYSTEM_USER_ID) throw new Error('The platform lakes system user cannot be deleted');
  let deleteCommitted = false;
  let integrationGrants: UserIntegrationGrants | null = null;
  let deletedAccount: IUserDocument | null = null;
  let subscriptionCancellation: AccountSubscriptionCancellation | null = null;
  const users: IUserRepository = Object.create(userRepository, {
    delete: {
      value: async (id: string) => {
        // Captured right before the row goes: the purge needs them to revoke the provider grants,
        // and they are unreadable once the delete commits.
        integrationGrants = await readUserIntegrationGrants(id);
        const target = await userRepository.findById(id);
        deletedAccount = target;
        // Capture customer IDs while the row exists. Self-serve deletion stays cancellable until
        // the transaction commits, so only the admin path may cancel subscriptions before it.
        const cancelAfterDelete = context.initiatedBy === 'self';
        const customerIds = cancelAfterDelete ? await readAccountSubscriptionCustomerIds(id) : undefined;
        if (!cancelAfterDelete) await context.assertInTransaction?.();
        const cancellation = cancelAfterDelete
          ? NO_SUBSCRIPTIONS_CANCELED
          : await cancelAccountSubscriptions(
              { userId: id, reason: 'account_deleted', deadline: Date.now() + SINGLE_USER_CANCEL_BUDGET_MS },
              context.logger
            );
        subscriptionCancellation = cancellation;
        const result = await withTransaction(async session => {
          await context.assertInTransaction?.();
          await activityCounterFence.retire(id, session);
          await deleteFeedbackAiForUser(id, { session });
          await deleteOrgAlertsForUser(id, { session });
          await eraseOrganizationRetentionForUser(id, { session });
          // Persona deletion reaches this shared path without the account erasure registry. Retain
          // aggregate counters under that registry's existing identity-redaction policy, atomically
          // with User removal, so reports never need to admit a legitimately deleted persona.
          await new SubjectErasureExecutor(
            accountDataSubject((await userRepository.findById(id)) ?? { id }),
            async () => {},
            { CounterLog: infraHolders.CounterLog },
            session
          ).run();
          const deleted = await userRepository.delete(id);
          await FeedbackNoteModel.deleteMany({ userId: id.toLowerCase() });
          // A throw aborts the delete: an erasure with no record could not be repeated after a restore.
          await erasureRecordRepository.record({
            idHash: erasureIdHash(id),
            keyId: erasureKeyId(),
            pseudonym: erasurePseudonym(id),
            erasedAt: new Date(),
            initiatedBy: context.initiatedBy,
          });
          await context.recordInTransaction?.(target, cancellation);
          await context.afterDeleteInTransaction?.(session);
          return deleted;
        });
        deleteCommitted = true;
        context.onDeleteCommitted?.();
        if (cancelAfterDelete) {
          // Cancellation can win until the guarded delete commits. Do no external writes before
          // that point: a failed due-date guard must leave a restored account's subscriptions alone.
          subscriptionCancellation = await cancelAccountSubscriptions(
            { userId: id, reason: 'account_deleted', customerIds, deadline: Date.now() + SINGLE_USER_CANCEL_BUDGET_MS },
            context.logger
          );
        }
        return result;
      },
    },
  });

  try {
    const result = await commitDelete(users);
    return { result, subscriptionCancellation };
  } finally {
    if (deleteCommitted) {
      await purgeDeletedUserData(userId, {
        deletedBy: context.deletedBy,
        logger: context.logger,
        integrationGrants,
      });
      await emitAccountDeleted(deletedAccount, context.initiatedBy);
    }
  }
}
