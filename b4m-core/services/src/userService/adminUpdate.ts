import { z } from 'zod';
import {
  updateUserSchema,
  applyBaseUserUpdates,
  toUserUpdatePartial,
  validateUsernameChange,
  writeUserUpdate,
  EMAIL_IN_USE_MESSAGE,
} from './update';
import {
  ConflictError,
  MAX_STORAGE_LIMIT_MB,
  THROTTLE_TIERS,
  resolveUserStorageLimit,
  CreditHolderType,
  ICreditTransactionRepository,
  IOrganizationDocument,
  IUserRepository,
  Permission,
  IFriendshipModelAdapter,
  IUserApiKeyRepository,
  IRealtimeConnectionRepository,
  type SignupRiskReviewState,
  SuspensionReasonCategorySchema,
  hasAdminPermission,
  assertCanActOnAdminTarget,
  NotFoundError,
  type ResolveAdminRoles,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError, secureParameters } from '@bike4mind/utils';
import {
  pauseDepartedMemberSchedules,
  type PauseDepartedMemberSchedulesAdapters,
} from '../organizationService/pauseDepartedMemberSchedules';
import type { OrgArtifactRoleDepartureAdapter } from '../organizationService/purgeOrgMembership';
import { sendFriendRequest } from '../friendshipService/sendFriendRequest';
import { addCreditsWithLedgerRow } from '../creditService/addCredits';
import { subtractCreditsWithLedgerRow } from '../creditService/subtractCredits';
import { MODERATION_POLICY } from './moderationPolicy';
import { entersBlockedState } from './accountState';
import { withPreviousEmail } from './verifyEmailChange';
import { endRealtimeConnections } from '../authSessionService/endRealtimeConnections';
import { Logger } from '@bike4mind/observability';

const MAX_CREDIT_VALUE = 1_000_000_000;

export const adminUpdateUserSchema = updateUserSchema.extend({
  id: z.string(),
  // Admins can directly update email addresses without verification
  email: z.string().trim().toLowerCase().pipe(z.email()).optional(),
  role: z.string().optional().nullable(),
  isAdmin: z.boolean().optional(),
  // Admin-only: `tags` was removed from the base self-service schema because it
  // feeds access control. Re-declared here so admins can still manage user tags.
  tags: z.array(z.string()).nullable().optional(),
  organizationId: z.string().optional().nullable(),
  storageLimit: z.number().min(0).max(MAX_STORAGE_LIMIT_MB).optional(),
  storageLimitOverride: z.number().min(0).max(MAX_STORAGE_LIMIT_MB).nullable().optional(),
  currentCredits: z.number().int().min(0).max(MAX_CREDIT_VALUE).optional(),
  isBanned: z.boolean().optional(),
  // The reason the suspended user is told (a fixed category, never the detection signal). Cleared when
  // `isBanned` goes false; see accountSuspensionCategories.ts.
  suspensionReasonCategory: SuspensionReasonCategorySchema.nullable().optional(),
  isModerated: z.boolean().optional(),
  subscribedUntil: z.string().optional().nullable(),
  systemFiles: z.array(z.object({ fileId: z.string(), enabled: z.boolean() })).optional(),
  level: z.enum(['DemoUser', 'PaidUser', 'VIPUser', 'ManagerUser', 'AdminUser']).optional(),
  lastNotebookId: z.string().optional().nullable(),
  numReferralsAvailable: z.number().optional(),
  disputePending: z.boolean().optional(),
  // Admin control over the per-user moderation escalation state. Routed through
  // `setModerationStatus` (not the generic field spread) so `throttledUntil` stays consistent -
  // this is how an admin confirms a `suspend_pending`
  // account, lifts a throttle/suspension back to `active`, or manually throttles.
  moderationStatus: z.enum(['active', 'throttled', 'suspend_pending', 'suspended']).optional(),
  // Human-readable reason for a manual credit adjustment. Not a user-doc field:
  // it is stripped from the doc write and persisted on the audited
  // CreditTransaction (description + metadata.note) instead. See `currentCredits`
  // routing in `adminUpdateUser`.
  creditReason: z.string().max(500).optional(),
  // Signed credit adjustment (e.g. -50 / +100) from the admin credit-adjustment UI.
  // Applied verbatim to the ledger so interim spend between the admin's page load and
  // this write is never refunded (the failure mode of sending a frozen client snapshot
  // as an absolute `currentCredits`). Not a user-doc field: stripped from the doc write
  // and routed to addCredits/subtractCredits. Takes precedence over `currentCredits`.
  creditDelta: z.number().int().min(-MAX_CREDIT_VALUE).max(MAX_CREDIT_VALUE).optional(),
  // Why the admin role is being granted or revoked. Not a user-doc field: the route records it on
  // the audit entry, and it is stripped from the doc write here.
  roleChangeReason: z.string().max(500).optional(),
  // Restricted-tier change. Not user-doc fields: the route applies them via `setThrottleTier`
  // (the only writer of `throttle`) and audits them, so they are stripped from the doc write here.
  throttleTier: z.enum(THROTTLE_TIERS).optional(),
  throttleReason: z.string().max(500).optional(),
  // Why `isBanned` or `isModerated` is changing. Like `roleChangeReason`, audit-only and stripped here.
  statusChangeReason: z.string().max(500).optional(),
});

export type AdminUpdateUserParameters = z.infer<typeof adminUpdateUserSchema>;

/**
 * The fields a `users:moderate` delegate may write: suspend, restrict, moderation status and the
 * limited tier. Every other field stays full-admin. The user update route checks the same set first,
 * so a delegate gets a 403 naming the field rather than this function's generic refusal.
 */
export const MODERATION_UPDATE_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'isBanned',
  'suspensionReasonCategory',
  'isModerated',
  'moderationStatus',
  'statusChangeReason',
  'throttleTier',
  'throttleReason',
]);

const writesOnlyModerationFields = (params: Record<string, unknown>): boolean =>
  Object.entries(params).every(([field, value]) => value === undefined || MODERATION_UPDATE_FIELDS.has(field));

export interface AdminUpdateUserAdapters {
  db: {
    users: IUserRepository;
    organizations: {
      findById: (id: string) => Promise<IOrganizationDocument | null>;
      update: (organization: Partial<IOrganizationDocument> & { id: string }) => Promise<unknown>;
    };
    friendship: IFriendshipModelAdapter;
    // Required: a ban, dispute or suspension must deactivate the user's API keys.
    userApiKeys: Pick<IUserApiKeyRepository, 'deactivateAllByUserId'>;
    // Required: a ban, dispute or suspension must also end the user's realtime connections.
    realtimeConnections: Pick<IRealtimeConnectionRepository, 'endConnections'>;
    // Required: every admin balance change goes through the ledger (addCredits/subtractCredits),
    // so no admin adjustment can land without a CreditTransaction row.
    creditTransactions: ICreditTransactionRepository;
    // Required: moving someone to another organization ends their membership of the old one.
    orgArtifactRoles: OrgArtifactRoleDepartureAdapter;
  } & Omit<PauseDepartedMemberSchedulesAdapters['db'], 'users'>;
  /** Resolves the acting admin's role permissions on the re-read below. */
  resolveAdminRoles?: ResolveAdminRoles;
  /**
   * Re-runs the admin grant cap (apps/client/server/admin/creditGrants/tierCap.ts) for the grant computed
   * here from the balance this write reads, which can exceed the caller's earlier read; throws to refuse.
   * Called only for a positive grant, before anything is written.
   */
  confirmCreditGrant?: (credits: number) => Promise<void>;
}

/**
 * Credits an admin update grants: a positive `creditDelta`, or else an absolute `currentCredits` above the
 * balance (`new - old`). 0 for a deduction or no credit change; a negative change is never a grant.
 */
export function adminCreditGrant(
  params: Pick<AdminUpdateUserParameters, 'creditDelta' | 'currentCredits'>,
  previousBalance: number
): number {
  if (params.creditDelta !== undefined) return Math.max(0, params.creditDelta);
  if (params.currentCredits === undefined) return 0;
  return Math.max(0, params.currentCredits - previousBalance);
}

/** The balance change an admin update applied; signed, after the non-negative floor. */
export type AdminCreditAdjustment = {
  credits: number;
  previousBalance: number;
  resultingBalance: number;
  note?: string;
  /** The CreditTransaction row the adjustment wrote; the audit entry links to it. */
  creditTransactionId?: string;
};

export type AdminUpdateUserResult = {
  user: Awaited<ReturnType<IUserRepository['findById']>>;
  creditAdjustment: AdminCreditAdjustment | null;
  /** The signup risk review state the ban moved to 'banned', for the route's audit entry. */
  bannedRiskReviewFrom: SignupRiskReviewState | null;
};

async function sendFriendRequestsToOrgMembers(
  adminId: string,
  organization: IOrganizationDocument,
  db: AdminUpdateUserAdapters['db']
) {
  const memberUserIds = organization.users.map(user => user.userId).filter(userId => userId !== adminId);

  for (const memberId of memberUserIds) {
    try {
      await sendFriendRequest(
        {
          requesterId: adminId,
          recipientId: memberId,
          message: 'Organization admin friend request',
        },
        { db }
      );
    } catch (error) {
      if (error instanceof BadRequestError) {
        Logger.info('Error sending friend request', { memberId, error });
        return;
      }
      throw error;
    }
  }
}

export async function adminUpdateUser(
  userId: string,
  parameters: AdminUpdateUserParameters,
  { db, resolveAdminRoles, confirmCreditGrant }: AdminUpdateUserAdapters
): Promise<AdminUpdateUserResult> {
  const params = secureParameters(parameters, adminUpdateUserSchema);
  const stored = await db.users.findById(userId);
  const admin = stored && resolveAdminRoles ? await resolveAdminRoles(stored) : stored;
  const moderates = !!admin && hasAdminPermission(admin, 'users:moderate') && writesOnlyModerationFields(params);
  if (!admin || !(admin.isAdmin || moderates)) {
    throw new ForbiddenError('Unauthorized');
  }

  const user = await db.users.findByIdWithPassword(params.id);
  if (!user) {
    throw new NotFoundError('User not found');
  }
  assertCanActOnAdminTarget(admin, user, 'suspend or restrict');
  await validateUsernameChange(user, params, db.users, { allowReservedUsername: true });
  if (params.email !== undefined && params.email !== user.email) {
    if (await db.users.existsOtherUserWithEmail(params.email, user.id)) {
      throw new ConflictError(EMAIL_IN_USE_MESSAGE);
    }
  }

  // Route a `currentCredits` change through the audited ledger; its atomic `$inc` is the
  // sole owner of the balance. The ledger runs
  // before every other write, but this function is not atomic on its own (callers
  // wrap it in a transaction):
  // - a ledger failure can still leave a CreditTransaction row for credits never
  //   applied (addCredits/subtractCredits write the row before the `$inc`);
  // - a failure after the ledger leaves the balance committed and skips the org
  //   membership move, the doc write, the moderation transition, and the API-key
  //   deactivation.
  //
  // `moderationStatus`/`creditReason`/`creditDelta`/`roleChangeReason`/`statusChangeReason` are handled
  // out-of-band (a dedicated repo call, the CreditTransaction record, the ledger, and the route's audit
  // entries) - pull them out so they never land as stray top-level fields on the user doc.
  const previousBalance = user.currentCredits ?? 0;
  const {
    moderationStatus,
    creditReason,
    creditDelta: signedDelta,
    roleChangeReason,
    throttleTier: _throttleTier,
    throttleReason: _throttleReason,
    statusChangeReason,
    ...baseParams
  } = params;
  // Which moderation statuses block (only `suspended`) lives in accountState.ts, shared with the
  // Stripe dispute path and the client use-time gate.
  const enteringBlockedState = entersBlockedState(user, {
    isBanned: params.isBanned ?? user.isBanned,
    disputePending: params.disputePending ?? user.disputePending,
    moderation: { status: moderationStatus ?? user.moderation?.status },
  });
  // A signed `creditDelta` is applied verbatim (no interim-spend refund). Absolute
  // `currentCredits` falls back to delta-from-snapshot.
  const rawDelta =
    signedDelta !== undefined
      ? signedDelta
      : params.currentCredits !== undefined && params.currentCredits !== previousBalance
        ? params.currentCredits - previousBalance
        : 0;
  // A deduction never drives the balance further down than zero, and is rejected outright when
  // there is nothing to deduct so the caller does not see a silent success.
  if (rawDelta < 0 && previousBalance <= 0) {
    throw new BadRequestError('Balance is already at or below zero; nothing to deduct');
  }
  const creditDelta = rawDelta < 0 ? Math.max(rawDelta, -previousBalance) : rawDelta;
  if (confirmCreditGrant && creditDelta > 0) await confirmCreditGrant(creditDelta);
  const note = creditReason?.trim() || undefined;

  const requestedOverride =
    params.storageLimitOverride !== undefined ? params.storageLimitOverride : params.storageLimit;
  const storageParams =
    requestedOverride !== undefined
      ? {
          storageLimitOverride: requestedOverride,
          storageLimit: resolveUserStorageLimit({
            storageLimitOverride: requestedOverride,
            planStorageLimit: user.planStorageLimit,
          }).limitMb,
        }
      : {};
  // The stamp confers paid standing, which an admin comps with an `admin_grant` subscription, never
  // with a credit adjustment alone. A net grant to an account with a purchase on the ledger re-stamps
  // it: that is the repair for a purchase whose balance $inc (and so its stamp) never ran, which
  // creditPurchaseReconciliation keeps flagging until the stamp is at least as new as the row. A purchase
  // that was refunded or lost a dispute does not count, so a grant never re-confers what the reversal revoked.
  const restoresPurchaseStamp =
    creditDelta > 0 && (await db.creditTransactions.findUnreversedPurchase(params.id, CreditHolderType.User)) !== null;
  // Reinstating clears the reason, so a later suspension without one cannot resurface a stale category.
  const suspensionParams = params.isBanned === false ? { suspensionReasonCategory: null } : {};
  const emailHistoryParams =
    params.email !== undefined && params.email !== user.email
      ? { previousEmails: withPreviousEmail(user.previousEmails, user.email, params.email) }
      : {};
  const builtParams = {
    ...baseParams,
    ...storageParams,
    ...suspensionParams,
    ...emailHistoryParams,
    ...(restoresPurchaseStamp ? { lastCreditsPurchasedAt: new Date() } : {}),
  };
  const builtUser = applyBaseUserUpdates(user, builtParams);
  // Persist ONLY the fields this request changed, never a spread of the read snapshot -
  // that is what let an admin save round-trip (and revert) a concurrent tokenVersion bump
  // or credit deduction. `currentCredits` is always dropped so its `$set` can never overwrite
  // the balance outside the ledger `$inc`.
  const writeData = toUserUpdatePartial(builtUser, builtParams);
  delete (writeData as { currentCredits?: number }).currentCredits;
  // An org move settles the payer below by the shared join and departure rules, never as a plain write.
  delete (writeData as { organizationId?: string | null }).organizationId;

  // Validate the org move before the ledger so an unknown org cannot leave a
  // committed balance behind; the membership writes themselves stay after it.
  let currentOrg: IOrganizationDocument | null = null;
  let newOrg: IOrganizationDocument | null = null;
  if (params.organizationId && user.organizationId !== params.organizationId) {
    // A payer the user picked is not the organization the admin is moving them out of, so they only join.
    if (user.organizationId && !user.hasChosenPayer) {
      currentOrg = await db.organizations.findById(user.organizationId);
      if (!currentOrg) {
        throw new Error('Organization not found');
      }
    }
    newOrg = await db.organizations.findById(params.organizationId);
    if (!newOrg) {
      throw new Error('Organization not found');
    }
  }

  // Records the actor, delta, resulting balance, and reason as a generic_add /
  // generic_deduct CreditTransaction (ordering and failure modes: see above).
  let creditAdjustment: AdminCreditAdjustment | null = null;
  if (creditDelta !== 0) {
    // Predicted from the read snapshot; an absolute set is applied as a delta, so concurrent
    // spend before the atomic $inc makes the committed balance differ from this value.
    const resultingBalance = previousBalance + creditDelta;
    const metadata: Record<string, unknown> = { actorId: userId, previousBalance, resultingBalance };
    if (note) {
      metadata.note = note;
    }
    const creditAdapters = {
      db: { creditTransactions: db.creditTransactions },
      creditHolderMethods: db.users,
      balanceCap: 'enforce' as const,
      onBalanceCapExceeded: 'refuse' as const,
    };
    const { creditTransactionId } =
      creditDelta > 0
        ? await addCreditsWithLedgerRow(
            {
              ownerId: params.id,
              ownerType: CreditHolderType.User,
              credits: creditDelta,
              type: 'generic_add',
              reason: 'admin_adjustment',
              description: note || 'Admin credit adjustment',
              metadata,
            },
            creditAdapters
          )
        : await subtractCreditsWithLedgerRow(
            {
              ownerId: params.id,
              ownerType: CreditHolderType.User,
              credits: Math.abs(creditDelta),
              type: 'generic_deduct',
              reason: 'admin_adjustment',
              description: note || 'Admin credit adjustment',
              metadata,
            },
            creditAdapters
          );
    creditAdjustment = { credits: creditDelta, previousBalance, resultingBalance, note, creditTransactionId };
  }

  if (currentOrg) {
    const remainingUsers = currentOrg.users.filter(userDetail => userDetail.userId !== user.id);
    const without = (ids: string[] | undefined) => (ids ?? []).filter(id => String(id) !== user.id);
    await db.organizations.update({
      id: currentOrg.id,
      users: remainingUsers,
      adminUserIds: without(currentOrg.adminUserIds),
      billingManagerUserIds: without(currentOrg.billingManagerUserIds),
      publisherUserIds: without(currentOrg.publisherUserIds),
    });
    // Naming the organization the user is already in also lands here, and re-adds them below: not a departure.
    if (String(currentOrg.id) !== params.organizationId) {
      await db.orgArtifactRoles.deleteForDepartedMember(String(currentOrg.id), user.id);
      // The owner keeps their seat without a users[] row, so for them this is not a departure.
      if (String(currentOrg.userId) !== user.id) {
        await pauseDepartedMemberSchedules(user.id, String(currentOrg.id), { db });
      }
    }
  }

  if (newOrg) {
    await sendFriendRequestsToOrgMembers(userId, newOrg, db);

    // The owner holds a seat without a row, and a target already in users[] keeps one row (read
    // merged in) rather than gaining a duplicate.
    if (String(newOrg.userId) !== user.id) {
      const existing = newOrg.users.find(userDetail => userDetail.userId === user.id);
      const permissions = [...new Set([...(existing?.permissions ?? []), Permission.read])];
      const updatedUsers = [
        ...newOrg.users.filter(userDetail => userDetail.userId !== user.id),
        { userId: user.id, permissions },
      ];
      await db.organizations.update({ id: newOrg.id, users: updatedUsers });
    }
  }

  if (params.organizationId === null) await db.users.resetPayer(user.id);
  if (currentOrg && newOrg && String(currentOrg.id) !== String(newOrg.id)) {
    await db.users.clearPayerForOrganization(user.id, String(currentOrg.id));
  }
  if (newOrg) await db.users.fillPayerOnJoin(user.id, String(newOrg.id));

  await writeUserUpdate(db.users, writeData);

  // Settles a signup risk review the way the bulk ban does (bulkAbuseResponse banStep). Unbanning
  // leaves it 'banned'.
  let bannedRiskReviewFrom: SignupRiskReviewState | null = null;
  const reviewState = user.riskScore?.reviewState;
  if (params.isBanned && !user.isBanned && reviewState && reviewState !== 'banned') {
    if (await db.users.setRiskReviewState(params.id, reviewState, 'banned')) bannedRiskReviewFrom = reviewState;
  }

  // Apply the moderation escalation transition last so it authoritatively sets
  // `moderation.status` and `throttledUntil`. It leaves `isModerated` as written above.
  if (moderationStatus) {
    await db.users.setModerationStatus(params.id, moderationStatus, {
      throttledUntil:
        moderationStatus === 'throttled' ? new Date(Date.now() + MODERATION_POLICY.throttleDurationMs) : null,
    });
  }

  // Leaving the state later does not reactivate keys; the user mints new ones.
  if (enteringBlockedState) {
    await db.userApiKeys.deactivateAllByUserId(params.id);
    await endRealtimeConnections({ userId: params.id }, { db });
  }

  const finalUser = await db.users.findById(params.id);

  return { user: finalUser, creditAdjustment, bannedRiskReviewFrom };
}
