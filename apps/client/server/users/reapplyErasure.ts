import {
  Organization,
  User,
  erasureRecordRepository,
  lakeFollowRepository,
  realtimeConnectionRepository,
  userRepository,
  withTransaction,
  activityCounterFence,
  deleteFeedbackAiForUser,
  deleteOrgAlertsForUser,
  eraseOrganizationRetentionForUser,
  FeedbackNoteModel,
  type IErasureRecord,
} from '@bike4mind/database';
import { ForbiddenError, PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { purgeDeletedUserData } from '@bike4mind/server-utils/services/purgeDeletedUserData';
import { purgeAccountContent } from '@bike4mind/server-utils/users/purgeAccountContent';
import { purgeAccountFiles } from '@bike4mind/server-utils/users/purgeAccountFiles';
import { erasureRegistry } from '@bike4mind/server-utils/dataSubject/erasureRegistry';
import { resolveAccountDataSubject } from '@bike4mind/server-utils/dataSubject/accountSubject';
import { assertContributedRegistryValid } from '@bike4mind/server-utils/dataSubject/registry/index';

type ReapplyLogger = Pick<Logger, 'info' | 'warn' | 'error'>;

/**
 * Erase an account again after a database restore brought its rows back, repeating what the original
 * path removed (record.initiatedBy): a self-serve or unknown-path erasure also purges files, content and
 * the personal org (completeAccountDeletion.ts); an admin one deletes the row and runs the shared
 * purge only. An admin Delete (server/admin/deleteUserAsAdmin.ts) now stamps `deletion.source: 'admin'`
 * and runs the full purge like an admin erasure; records written before that change carry no such
 * stamp and purged no content, so the restored row decides: a scheduled admin deletion
 * (`deletion.source` or the `deletion.erasureScope` snapshot) was an erasure and is repeated in full.
 * Keep in sync with those and with hardDeleteUser.ts.
 *
 * Sends no notifications or billing calls: no subscription cancel, deletion email, analytics event or
 * Slack/email notification, and `integrationGrants: null` skips the provider revokes. The original
 * erasure already did those, and repeating them would bill, mail or notify someone about a stale
 * event. It does repeat the idempotent storage, CDN-invalidation and search-index deletes.
 *
 * The record is written in the same transaction as the row delete, so the restored database holds
 * proof of the erasure again. The purge sub-steps after the delete log and swallow their own errors,
 * and a re-run no longer finds the user: a caller must treat any logged error as a partial purge that
 * needs a manual follow-up.
 *
 * Returns the ids of non-personal organisations the account still owned in the restored data: they are
 * left without an owner and need reassigning.
 */
export async function reapplyErasure(
  userId: string,
  { record, logger }: { record: IErasureRecord; logger: ReapplyLogger }
): Promise<{ ownedOrganizationIds: string[] }> {
  const principal = await User.findById(userId, { _id: 1 }).lean<{ _id: unknown }>();
  if (
    userId === PLATFORM_LAKES_SYSTEM_USER_ID ||
    (principal && String(principal._id) === PLATFORM_LAKES_SYSTEM_USER_ID)
  ) {
    throw new ForbiddenError('The platform lakes system user cannot be erased.');
  }
  const owned = await Organization.find({ userId, deletedAt: null, personal: { $ne: true } }, { _id: 1 }).lean();
  const writeRecord = () => erasureRecordRepository.record(record);
  const restored = await User.findById(userId, { email: 1, previousEmails: 1, deletion: 1 }).lean<{
    email?: string | null;
    previousEmails?: string[];
    deletion?: { source?: string; erasureScope?: unknown } | null;
  }>();
  const subject = await resolveAccountDataSubject({
    id: userId,
    email: restored?.email,
    previousEmails: restored?.previousEmails,
  });
  const adminErasure = restored?.deletion?.source === 'admin' || restored?.deletion?.erasureScope != null;
  // Fail before deleting the retry anchor if realtime invalidation cannot complete. Unlike the
  // best-effort revoke service, replay must report a partial erasure as a failure.
  await realtimeConnectionRepository.endConnections({ userId });
  if (record.initiatedBy !== 'admin' || adminErasure) {
    // File erasure acquires its own User lease and permanent export fence, including restored
    // accounts without a deletion schedule. No scheduled-deletion lease exists for content replay.
    const assertLease = async () => {};
    assertContributedRegistryValid();
    await purgeAccountFiles(userId, { logger, assertLease });
    await purgeAccountContent(userId, { logger, assertLease });
    await erasureRegistry.erase(subject, assertLease);
    await withTransaction(async session => {
      await Organization.deleteMany({ userId, personal: true }, { hardDelete: true });
      await activityCounterFence.retire(userId, session);
      await deleteFeedbackAiForUser(userId, { session });
      await deleteOrgAlertsForUser(userId, { session });
      await eraseOrganizationRetentionForUser(userId, { session });
      await FeedbackNoteModel.deleteMany({ userId: userId.toLowerCase() }, { session });
      await userRepository.delete(userId);
      await writeRecord();
    });
  } else {
    await withTransaction(async session => {
      await activityCounterFence.retire(userId, session);
      await deleteFeedbackAiForUser(userId, { session });
      await deleteOrgAlertsForUser(userId, { session });
      await eraseOrganizationRetentionForUser(userId, { session });
      await FeedbackNoteModel.deleteMany({ userId: userId.toLowerCase() }, { session });
      await userRepository.delete(userId);
      await writeRecord();
    });
  }
  // A restored account can reconnect during a long purge. Once its row is gone, close that
  // window with another invalidation; failures propagate as a partial purge needing follow-up.
  try {
    await realtimeConnectionRepository.endConnections({ userId });
  } finally {
    try {
      await lakeFollowRepository.deleteAllForUser(userId);
    } catch (err) {
      logger.error(`Failed to delete lake follows during erasure reapply: ${String(err)}`);
    }
    await purgeDeletedUserData(userId, { deletedBy: 'erasure-reapply', logger, integrationGrants: null });
  }
  return { ownedOrganizationIds: owned.map(o => String(o._id)) };
}
