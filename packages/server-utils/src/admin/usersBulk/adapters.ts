import {
  CreditHolderType,
  assertCanActOnAdminTarget,
  type ShadowDetectionItem,
  type UserModerationStatus,
} from '@bike4mind/common';
import {
  User,
  UserApiKey,
  adminAuditLogRepository,
  cacheRepository,
  creditTransactionRepository,
  mongoose,
  realtimeConnectionRepository,
  shadowDetectionRepository,
  userApiKeyRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { adminAuditService, authSessionService, creditService } from '@bike4mind/services';
import type { Logger } from '@bike4mind/observability';
import { adminUsersPipeline } from '../usersList/listAdminUsers';
import { LIVE_API_KEY_STATUS } from '../usersList/adminUsersQuery';
import {
  loadCreditGrantPolicy,
  requestAuditWriter,
  systemAuditActor,
  type AdminAuditWriter,
  type recordAdminActionFromRequest,
} from '../../utils/adminAudit';
import { addBlockedEmailDomains, readBlockedEmailDomains, removeBlockedEmailDomains } from '../blockedEmailDomains';
import { cancelAccountSubscriptions, subscriptionCancellationAudit } from '../../billing/cancelAccountSubscriptions';
import type { ApplyDeps, ExecuteDeps } from './execute';
import type { GradeBatchDetections, RevertBatchDetectionGrades, UsersBulkAuditEntry, UsersBulkDb } from './ports';
import type { BulkUser, PreviewDeps, ResolveDeps } from './resolve';
import type { UndoDeps } from './undo';

type AuditRequest = Parameters<typeof recordAdminActionFromRequest>[0];

// ms. One page read; a filter the indexes cannot serve fails rather than queues.
const PAGE_MAX_TIME_MS = 10_000;

const BULK_USER_PROJECTION = {
  name: 1,
  email: 1,
  username: 1,
  isAdmin: 1,
  adminPermissions: 1,
  adminRoleIds: 1,
  isBanned: 1,
  isModerated: 1,
  tags: 1,
  currentCredits: 1,
  disputePending: 1,
  'moderation.status': 1,
} as const;

type BulkUserRow = {
  _id: unknown;
  name?: string | null;
  email?: string | null;
  username?: string | null;
  isAdmin?: boolean | null;
  adminPermissions?: string[] | null;
  adminRoleIds?: unknown[] | null;
  isBanned?: boolean | null;
  isModerated?: boolean | null;
  tags?: string[] | null;
  currentCredits?: number | null;
  disputePending?: boolean | null;
  moderation?: { status?: UserModerationStatus | null } | null;
};

const toBulkUser = (row: BulkUserRow): BulkUser => ({
  id: String(row._id),
  name: row.name ?? null,
  email: row.email ?? null,
  username: row.username ?? null,
  isAdmin: row.isAdmin === true,
  adminPermissions: row.adminPermissions ?? [],
  adminRoleIds: (row.adminRoleIds ?? []).map(String),
  isBanned: row.isBanned === true,
  isModerated: row.isModerated === true,
  tags: row.tags ?? [],
  currentCredits: row.currentCredits ?? 0,
  disputePending: row.disputePending === true,
  moderationStatus: row.moderation?.status ?? null,
});

export const usersBulkResolveDeps: ResolveDeps = {
  findUsersByIds: async ids =>
    (
      await User.find({ _id: { $in: ids } })
        .select(BULK_USER_PROJECTION)
        .lean<BulkUserRow[]>()
    ).map(toBulkUser),
  openFilterPages: async (filter, now) => {
    // adminUsersPipeline leads with the filter's $match; the cursor and the sort go right there, ahead
    // of any later stages, so each page is an indexed range scan on _id.
    const [leading, ...rest] = await adminUsersPipeline(filter, now);
    if (!leading || !('$match' in leading)) throw new Error('adminUsersPipeline must start with a $match stage');
    return async (afterId, limit) =>
      (
        await User.aggregate<BulkUserRow>([
          afterId
            ? { $match: { $and: [leading.$match, { _id: { $gt: new mongoose.Types.ObjectId(afterId) } }] } }
            : leading,
          { $sort: { _id: 1 } },
          ...rest,
          { $limit: limit },
          { $project: BULK_USER_PROJECTION },
        ]).option({ maxTimeMS: PAGE_MAX_TIME_MS })
      ).map(toBulkUser);
  },
};

export const usersBulkPreviewDeps: PreviewDeps = {
  countLiveApiKeys: async userIds => {
    const rows = await UserApiKey.aggregate<{ _id: string; count: number }>([
      { $match: { userId: { $in: userIds }, status: LIVE_API_KEY_STATUS } },
      { $group: { _id: '$userId', count: { $sum: 1 } } },
    ]);
    return new Map(rows.map(row => [row._id, row.count]));
  },
  blockedEmailDomains: readBlockedEmailDomains,
};

export const usersBulkDb: UsersBulkDb = {
  findUser: async userId => {
    const row = await User.findById(userId).select(BULK_USER_PROJECTION).lean<BulkUserRow>();
    return row ? toBulkUser(row) : null;
  },
  setFlag: async (userId, field, value) =>
    (await User.updateOne({ _id: userId, [field]: { $ne: value } }, { $set: { [field]: value } })).modifiedCount > 0,
  addTag: async (userId, tag) =>
    (await User.updateOne({ _id: userId, tags: { $ne: tag } }, { $addToSet: { tags: tag } })).modifiedCount > 0,
  removeTag: async (userId, tag) =>
    (await User.updateOne({ _id: userId, tags: tag }, { $pull: { tags: tag } })).modifiedCount > 0,
  revokeLiveApiKeys: ({ userId, revokedBy, reason, batchId }) =>
    userApiKeyRepository.revokeLiveByUserId(userId, { revokedBy, revokedReason: reason, batchId }),
  reactivateApiKeys: (userId, keys, batchId) => userApiKeyRepository.reactivateByIds(userId, keys, batchId),
  adjustCredits: async ({ userId, delta, purpose, actorId, previousBalance, note, batchId }) => {
    // Same ledger rows and reason as the single-user admin adjustment (userService/adminUpdate.ts).
    const base = {
      ownerId: userId,
      ownerType: CreditHolderType.User,
      reason: 'admin_adjustment',
      description: 'Bulk admin credit adjustment',
      metadata: { actorId, previousBalance, resultingBalance: previousBalance + delta, note, batchId },
    } as const;
    const adapters = {
      db: { creditTransactions: creditTransactionRepository },
      creditHolderMethods: userRepository,
      // Undo returns the exact recorded deduction; ordinary grants still enforce the cap.
      balanceCap: purpose === 'deduction_reversal' ? ('exempt' as const) : ('enforce' as const),
      onBalanceCapExceeded: 'refuse' as const,
    };
    const { creditTransactionId } =
      delta > 0
        ? await creditService.addCreditsWithLedgerRow({ ...base, credits: delta, type: 'generic_add' }, adapters)
        : await creditService.subtractCreditsWithLedgerRow(
            { ...base, credits: -delta, type: 'generic_deduct' },
            adapters
          );
    return { creditTransactionId };
  },
};

/** The AdminSettings grant thresholds, read at most once per batch however many entries it writes. */
function oncePerBatchPolicy(): () => Promise<adminAuditService.CreditGrantPolicy> {
  let policy: Promise<adminAuditService.CreditGrantPolicy> | undefined;
  return () =>
    (policy ??= loadCreditGrantPolicy().catch((error: unknown) => {
      // Not cached on failure, so one transient settings read does not fail every user after it.
      policy = undefined;
      throw error;
    }));
}

const auditFor = (write: AdminAuditWriter, reason: string) => {
  const creditGrantPolicy = oncePerBatchPolicy();
  return ({ action, user, summary, changes, details, related }: UsersBulkAuditEntry) =>
    write(
      {
        action,
        target: { kind: 'user', id: user.id, displayName: user.email ?? user.username ?? user.id },
        summary,
        reason,
        changes,
        details,
        related,
      },
      { creditGrantPolicy }
    );
};

const runInTransaction =
  (logger?: Logger) =>
  <T>(fn: () => Promise<T>) =>
    withTransaction(() => fn(), { logger });

const endUserRealtimeConnections = (logger?: Logger) => (userId: string) =>
  authSessionService.endRealtimeConnections(
    { userId },
    { db: { realtimeConnections: realtimeConnectionRepository }, logger }
  );

type SubscriptionCancelAuditEntry = NonNullable<ReturnType<typeof subscriptionCancellationAudit>> & {
  target: { kind: 'user'; id: string; displayName: string };
};

/**
 * The cancelSubscriptions dep shared by the admin bulk path and the system path; `record` writes the
 * audit entry with that path's actor. Best-effort per the catalogue: the ban is committed, so a lost
 * entry must not fail the user.
 */
const cancelUserSubscriptions =
  (
    logger: Logger | undefined,
    record: (entry: SubscriptionCancelAuditEntry) => Promise<unknown>
  ): ExecuteDeps['cancelSubscriptions'] =>
  async (user, action, batchId, deadline) => {
    const cancelReason = action === 'contain' ? 'contained' : 'suspended';
    const result = await cancelAccountSubscriptions(
      { userId: user.id, reason: cancelReason, deadline },
      logger ?? console
    );
    const entry = subscriptionCancellationAudit(result, cancelReason);
    if (entry) {
      await record({
        ...entry,
        target: { kind: 'user', id: user.id, displayName: user.email ?? user.username ?? user.id },
        details: { ...entry.details, batchId },
      });
    }
    return result;
  };

/**
 * Deps for one user's steps run by the platform itself (no request, see applyActionToUser): entries
 * carry a system actor named `actorName` and the given reason.
 */
export function usersBulkSystemApplyDeps(actorName: string, reason: string, logger?: Logger): ApplyDeps {
  return {
    db: usersBulkDb,
    store: cacheRepository,
    withTransaction: runInTransaction(logger),
    audit: ({ action, user, summary, changes, details, related }) =>
      adminAuditService.recordAdminAction(
        {
          action,
          actor: systemAuditActor(actorName),
          target: { kind: 'user', id: user.id, displayName: user.email ?? user.username ?? user.id },
          summary,
          reason,
          context: { source: 'worker' },
          changes,
          details,
          related,
        },
        { db: { adminAuditLog: adminAuditLogRepository }, logger }
      ),
    endRealtimeConnections: endUserRealtimeConnections(logger),
    cancelSubscriptions: cancelUserSubscriptions(logger, entry =>
      adminAuditService.recordAdminAction(
        { ...entry, actor: systemAuditActor(actorName), reason, context: { source: 'worker' } },
        { db: { adminAuditLog: adminAuditLogRepository }, logger }
      )
    ),
    logger,
  };
}

/** The same audit details a grade on the Detections page writes (pages/api/admin/shadow-detections/verdict.ts). */
const detectionAuditDetails = (item: ShadowDetectionItem, batchId: string, source: string) => ({
  detectionId: item.id,
  detector: item.detector,
  policyVersion: item.policyVersion,
  wouldAction: item.wouldAction,
  verdict: item.verdict,
  userIds: item.userIds,
  batchId,
  source,
});

const detectionTarget = (item: ShadowDetectionItem) =>
  ({ kind: 'system', id: item.id, displayName: `Shadow detection ${item.id}` }) as const;

/** Audit failures are logged only: the grade is already committed and its history is the source of truth. */
async function auditDetectionGrades(
  write: AdminAuditWriter,
  logger: Logger | undefined,
  items: ShadowDetectionItem[],
  entry: (item: ShadowDetectionItem) => Parameters<AdminAuditWriter>[0]
): Promise<void> {
  for (const item of items) {
    try {
      await write(entry(item));
    } catch (error) {
      logger?.error(`Audit entry failed for shadow detection verdict ${item.id}`, error);
    }
  }
}

export const gradeBatchDetections =
  (write: AdminAuditWriter, logger?: Logger): GradeBatchDetections =>
  async ({ items, userIds, reason, reviewerId, batchId }) => {
    const result = await shadowDetectionRepository.gradeForBulkBatch({
      items,
      userIds,
      reason,
      reviewerId,
      batchId,
      onError: (id, error) => logger?.error(`Bulk batch grade failed for shadow detection ${id}`, error),
    });
    await auditDetectionGrades(write, logger, result.graded, item => ({
      action: 'security.detection.reviewed',
      target: detectionTarget(item),
      summary: `graded a ${item.detector} detection as confirmed_abuse by a bulk account action`,
      reason,
      details: detectionAuditDetails(item, batchId, 'users_bulk'),
    }));
    return {
      graded: result.graded.length + result.alreadyConfirmed.length,
      notGraded: result.conflicts.length + result.unrelated.length + result.missing.length + result.failed.length,
    };
  };

export const revertBatchDetectionGrades =
  (write: AdminAuditWriter, reason: string, logger?: Logger): RevertBatchDetectionGrades =>
  async batchId => {
    const { reverted, raced } = await shadowDetectionRepository.revertBatchGrades(batchId);
    if (raced.length > 0) {
      logger?.error('Undo left bulk batch detection grades in place after a concurrent change', { batchId, raced });
    }
    await auditDetectionGrades(write, logger, reverted, item => ({
      action: 'security.detection.reviewed',
      target: detectionTarget(item),
      summary: `removed the confirmed_abuse grade from a ${item.detector} detection by undoing a bulk account action`,
      reason,
      details: detectionAuditDetails(item, batchId, 'users_bulk_undone'),
    }));
    return reverted.length;
  };

/** Execute deps whose audit entries carry the request's actor and the admin's reason. */
export function usersBulkExecuteDeps(req: AuditRequest, reason: string, logger?: Logger): ExecuteDeps {
  return usersBulkExecuteDepsFor(requestAuditWriter(req), reason, logger);
}

/**
 * Execute deps whose every audit entry (users, domains, subscriptions) goes through `write`, so the
 * same Contain path runs from an admin request or a job with a system actor.
 */
export function usersBulkExecuteDepsFor(write: AdminAuditWriter, reason: string, logger?: Logger): ExecuteDeps {
  return {
    ...usersBulkResolveDeps,
    db: usersBulkDb,
    store: cacheRepository,
    withTransaction: runInTransaction(logger),
    audit: auditFor(write, reason),
    auditSummary: ({ summary, details }) =>
      write({
        action: 'user.bulk.executed',
        target: { kind: 'system', id: 'admin-users-bulk', displayName: 'Users bulk action' },
        summary,
        reason,
        details,
      }),
    blockEmailDomains: (domains, batchId) =>
      addBlockedEmailDomains(
        write,
        domains,
        added => `blocked signups from ${added.join(', ')} in bulk contain batch ${batchId}`
      ),
    endRealtimeConnections: endUserRealtimeConnections(logger),
    cancelSubscriptions: cancelUserSubscriptions(logger, entry => write({ ...entry, reason })),
    gradeDetections: gradeBatchDetections(write, logger),
    logger,
  };
}

export function usersBulkUndoDeps(
  req: AuditRequest,
  logger?: Logger,
  reason = 'Undo of a bulk action within its undo window'
): UndoDeps {
  const write = requestAuditWriter(req);
  return {
    db: usersBulkDb,
    authorizeTarget: user => assertCanActOnAdminTarget(req.user, user, 'undo actions on'),
    store: cacheRepository,
    withTransaction: runInTransaction(logger),
    audit: auditFor(write, reason),
    unblockEmailDomains: (domains, batchId) =>
      removeBlockedEmailDomains(
        write,
        domains,
        removed => `unblocked signups from ${removed.join(', ')} undoing bulk batch ${batchId}`
      ),
    revertDetectionGrades: revertBatchDetectionGrades(write, reason, logger),
    logger,
  };
}
