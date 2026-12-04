import { randomUUID } from 'node:crypto';
import {
  BadRequestError,
  ConflictError,
  type CreditBalanceCapExceededError,
  isCreditBalanceCapExceededError,
  type AuditChange,
} from '@bike4mind/common';
import {
  ADMIN_USERS_BULK_MAX,
  ADMIN_USERS_BULK_MAX_CREDIT_TOTAL,
  ADMIN_USERS_BULK_UNDO_WINDOW_MS,
  type AdminUsersBulkAction,
  type AdminUsersBulkExecuteRequest,
  type AdminUsersBulkResult,
  blocksEmailDomains,
  gradesDetections,
} from '../../app/utils/adminUsersBulk';
import type { AccountSubscriptionCancellation } from '../../billing/cancelAccountSubscriptions';
import { emailDomainsOf } from './emailDomains';
import {
  cohortHashOf,
  creditDeltaFor,
  exceedsCreditTotal,
  netCreditsAdded,
  resolveAdminUsersBulk,
  type BulkUser,
  type ResolveDeps,
} from './resolve';
import {
  EXECUTE_BUDGET_MS,
  SUBSCRIPTION_CANCEL_GRACE_MS,
  IDEMPOTENCY_TTL_MS,
  UNDO_RECORD_TTL_MS,
  USERS_BULK_CONCURRENCY,
  USER_OWNER_TTL_MS,
  errorMessage,
  idempotencyKey,
  undoKey,
  userOwnerKey,
  type GradeBatchDetections,
  type RunInTransaction,
  type UndoRecord,
  type UserUndoSnapshot,
  type UsersBulkAuditEntry,
  type UsersBulkDb,
  type UsersBulkLogger,
  type UsersBulkStore,
} from './ports';

export type ExecuteDeps = ResolveDeps & {
  db: UsersBulkDb;
  store: UsersBulkStore;
  withTransaction: RunInTransaction;
  /** Strict: called inside the user's transaction, so a failed write rolls that user back. */
  audit: (entry: UsersBulkAuditEntry) => Promise<unknown>;
  /** The per-batch summary entry; best-effort, as every user is already committed when it is written. */
  auditSummary: (entry: { summary: string; details: Record<string, unknown> }) => Promise<unknown>;
  /**
   * Adds owned domains to blockedEmailDomains in one audited write, outside any user's transaction.
   * Returns the domains actually added (one already covered by the list is skipped).
   */
  blockEmailDomains: (domains: string[], batchId: string) => Promise<string[]>;
  /** Ends the user's realtime sockets after a ban or key revoke commits. Must not throw. */
  endRealtimeConnections: (userId: string) => Promise<unknown>;
  /**
   * Cancels the user's Stripe subscriptions after a suspend or contain commits, and audits it. Must
   * not throw: a Stripe failure is returned in `failed`, never undoes the ban.
   */
  cancelSubscriptions: (
    user: BulkUser,
    action: BanActionType,
    batchId: string,
    deadline: number
  ) => Promise<AccountSubscriptionCancellation>;
  /**
   * Holds one user's positive credit change to the per-recipient admin grant cap before its transaction
   * (apps/client/server/admin/creditGrants/tierCap.ts). A refusal fails only that user, with its message.
   * Omitted: no cap applies.
   */
  capCreditGrant?: (user: BulkUser, credits: number) => Promise<CreditGrantHold>;
  /** Runs the request's detectionGrade after the users commit. Its failure never fails the batch. */
  gradeDetections: GradeBatchDetections;
  logger?: UsersBulkLogger;
  now?: () => Date;
  newBatchId?: () => string;
  /** ms after the start past which no new chunk is started; defaults to EXECUTE_BUDGET_MS. */
  budgetMs?: number;
};

/** `release` runs once the user's transaction has settled, committed or not. */
export type CreditGrantHold = { allowed: true; release: () => Promise<void> } | { allowed: false; message: string };

export type ExecuteActor = {
  id: string;
  /** The admin plus, under impersonation, the impersonated account: never acted on. */
  selfIds: string[];
  /** Only a full admin may act on accounts with delegated admin access; omitted means it may not. */
  fullAdmin?: boolean;
  /** Balances used by the approval gate for a direct set action. */
  creditBalances?: Readonly<Record<string, number>>;
};

export const AUDIT_ACTION = {
  suspend: 'user.bulk.suspended',
  restrict: 'user.bulk.restricted',
  adjustCredits: 'user.bulk.credits_adjusted',
  revokeApiKeys: 'user.bulk.api_keys_revoked',
  addTag: 'user.bulk.tagged',
  contain: 'user.bulk.contained',
} as const satisfies Record<AdminUsersBulkAction['type'], UsersBulkAuditEntry['action']>;

export type BanActionType = Extract<AdminUsersBulkAction['type'], 'suspend' | 'contain'>;
const isBanAction = (type: AdminUsersBulkAction['type']): type is BanActionType =>
  type === 'suspend' || type === 'contain';

type UserOutcome =
  | { status: 'applied'; snapshot: UserUndoSnapshot; subscriptionCancelError?: string }
  | { status: 'skipped'; canceledSubscriptions?: string[]; subscriptionCancelError?: string }
  | { status: 'failed'; userId: string; error: string };

export type ApplyContext = {
  action: AdminUsersBulkAction;
  actorId: string;
  reason: string;
  batchId: string;
  creditBalances?: Readonly<Record<string, number>>;
  /** Epoch ms past which a user's Stripe cancel makes no more requests. */
  cancelDeadline: number;
};

/** What one user's steps need: the batch-level seams (resolve, domains, summary) are not used. */
export type ApplyDeps = Pick<
  ExecuteDeps,
  'db' | 'store' | 'withTransaction' | 'audit' | 'endRealtimeConnections' | 'cancelSubscriptions' | 'logger'
>;

const isDoneEntry = (data: unknown): data is { state: 'done'; result: AdminUsersBulkResult } =>
  typeof data === 'object' &&
  data !== null &&
  (data as { state?: unknown }).state === 'done' &&
  typeof (data as { result?: unknown }).result === 'object';

/**
 * The steps for one user, inside its transaction. Returns null when nothing changed. `grantCeiling` is
 * the grant capCreditGrant cleared from the cohort read; a fresh balance that grants more is refused.
 */
async function applySteps(
  userId: string,
  { action, actorId, reason, batchId, creditBalances }: Omit<ApplyContext, 'cancelDeadline'>,
  deps: ApplyDeps,
  grantCeiling?: number
): Promise<UserUndoSnapshot | null> {
  const { db } = deps;
  const user = await db.findUser(userId);
  if (!user) throw new Error('User not found');
  if (creditBalances && creditBalances[userId] !== user.currentCredits) {
    throw new ConflictError('The credit balance changed; review this action again.');
  }
  const snapshot: UserUndoSnapshot = { userId };
  const changes: AuditChange[] = [];
  const details: Record<string, unknown> = { batchId };
  let creditTransactionId: string | undefined;

  if ((action.type === 'suspend' || action.type === 'contain') && (await db.setFlag(userId, 'isBanned', true))) {
    snapshot.banned = true;
    changes.push({ field: 'isBanned', before: false, after: true });
  }
  if (action.type === 'restrict' && (await db.setFlag(userId, 'isModerated', true))) {
    snapshot.moderated = true;
    changes.push({ field: 'isModerated', before: false, after: true });
  }
  if (action.type === 'addTag' && (await db.addTag(userId, action.tag))) {
    snapshot.tagAdded = action.tag;
    changes.push({ field: 'tags', before: user.tags, after: [...user.tags, action.tag] });
  }

  const delta = creditDeltaFor(action, user.currentCredits);
  if (grantCeiling !== undefined && delta > grantCeiling) {
    throw new ConflictError('The credit balance changed; review this action again.');
  }
  if (delta !== 0) {
    ({ creditTransactionId } = await db.adjustCredits({
      userId,
      delta,
      purpose: 'adjustment',
      actorId,
      previousBalance: user.currentCredits,
      note: reason,
      batchId,
    }));
    snapshot.creditDelta = delta;
    changes.push({ field: 'currentCredits', before: user.currentCredits, after: user.currentCredits + delta });
    // recordAdminAction reads a positive `credits` as a grant and applies the grant thresholds to it.
    details.credits = delta;
  }

  // A ban always disables the user's keys, as the single-user admin update does on entering a blocked state.
  if (action.type === 'revokeApiKeys' || action.type === 'contain' || snapshot.banned) {
    const revoked = await db.revokeLiveApiKeys({ userId, revokedBy: actorId, reason, batchId });
    if (revoked.length > 0) {
      snapshot.apiKeys = revoked;
      details.keysRevoked = revoked.length;
    }
  }

  if (changes.length === 0 && !snapshot.apiKeys) return null;
  // In the transaction, so the owner entry and the change commit together. See userOwnerKey.
  await deps.store.createOrUpdate({
    key: userOwnerKey(userId),
    result: { batchId },
    expiresAt: new Date(Date.now() + USER_OWNER_TTL_MS),
  });
  await deps.audit({
    action: AUDIT_ACTION[action.type],
    user,
    summary: summaryFor(action, snapshot),
    changes,
    details,
    related: creditTransactionId ? { creditTransactionId } : undefined,
  });
  return snapshot;
}

function summaryFor(action: AdminUsersBulkAction, snapshot: UserUndoSnapshot): string {
  const parts: string[] = [];
  if (snapshot.banned) parts.push('suspended');
  if (snapshot.moderated) parts.push('restricted AI access');
  if (snapshot.tagAdded) parts.push(`tagged "${snapshot.tagAdded}"`);
  if (snapshot.creditDelta) {
    parts.push(`${snapshot.creditDelta > 0 ? 'granted' : 'deducted'} ${Math.abs(snapshot.creditDelta)} credits`);
  }
  if (snapshot.apiKeys) parts.push(`revoked ${snapshot.apiKeys.length} API key(s)`);
  return `${parts.join(', ')} in a bulk ${action.type} action`;
}

async function applyToUser(user: BulkUser, context: ApplyContext, deps: ExecuteDeps): Promise<UserOutcome> {
  let hold: CreditGrantHold | null = null;
  try {
    const grant = Math.max(0, creditDeltaFor(context.action, user.currentCredits));
    if (grant > 0 && deps.capCreditGrant) hold = await deps.capCreditGrant(user, grant);
    if (hold && !hold.allowed) return { status: 'failed', userId: user.id, error: hold.message };
    // Also with no hold (grant 0), so a balance that fell since the cohort read cannot grant uncapped.
    const grantCeiling = deps.capCreditGrant ? grant : undefined;
    const snapshot = await deps.withTransaction(() => applySteps(user.id, context, deps, grantCeiling));
    const { type } = context.action;
    if (!snapshot) {
      if (!isBanAction(type)) return { status: 'skipped' };
      // A ban action changes nothing only for a user already suspended; still cancel, so a ban from
      // before this step existed is caught up.
      const holder: Pick<UserUndoSnapshot, 'canceledSubscriptions'> = {};
      const cancel = await cancelSubscriptionsOf(user, type, context, deps, holder);
      return { status: 'skipped', ...holder, ...cancel };
    }
    // After the commit, so a rollback never ends sockets for a ban that did not stick.
    if (snapshot.banned || snapshot.apiKeys) await deps.endRealtimeConnections(user.id);
    // Also after the commit: a Stripe cancel cannot roll back with the transaction.
    if (!isBanAction(type)) return { status: 'applied', snapshot };
    return {
      status: 'applied',
      snapshot,
      ...(await cancelSubscriptionsOf(user, type, context, deps, snapshot)),
    };
  } catch (error) {
    deps.logger?.error('Users bulk action failed for user', { userId: user.id, error });
    if (isCreditBalanceCapExceededError(error)) await auditCapRefusal(user, error, context, deps);
    return { status: 'failed', userId: user.id, error: errorMessage(error) };
  } finally {
    if (hold?.allowed) await hold.release();
  }
}

/** After the rollback, so the denied entry is not undone with the refused change. Best-effort, as a denial is. */
async function auditCapRefusal(
  user: BulkUser,
  error: CreditBalanceCapExceededError,
  { action, batchId }: ApplyContext,
  deps: Pick<ExecuteDeps, 'audit' | 'logger'>
) {
  try {
    await deps.audit({
      action: 'user.credits.denied',
      user,
      summary: `blocked a bulk credit adjustment: ${error.requestedCredits} credits would pass the balance cap`,
      details: {
        attemptedAction: AUDIT_ACTION[action.type],
        batchId,
        requestedCredits: error.requestedCredits,
        balance: error.balance,
        cap: error.cap,
      },
    });
  } catch (auditError) {
    deps.logger?.error('Users bulk balance cap refusal was not audited', { userId: user.id, error: auditError });
  }
}

/**
 * Cancels after the ban committed, so the user is `applied` whatever Stripe does: a failure is
 * reported beside it, never as a failed user, which would drop the ban from the undo record.
 */
async function cancelSubscriptionsOf(
  user: BulkUser,
  action: BanActionType,
  { batchId, cancelDeadline }: ApplyContext,
  deps: Pick<ExecuteDeps, 'cancelSubscriptions' | 'logger'>,
  snapshot: Pick<UserUndoSnapshot, 'canceledSubscriptions'>
): Promise<{ subscriptionCancelError?: string }> {
  try {
    const { canceled, failed } = await deps.cancelSubscriptions(user, action, batchId, cancelDeadline);
    if (canceled.length > 0) snapshot.canceledSubscriptions = canceled;
    return failed.length > 0 ? { subscriptionCancelError: failed.map(failure => failure.reason).join('; ') } : {};
  } catch (error) {
    deps.logger?.error('Users bulk subscription cancel failed for user', { userId: user.id, error });
    return { subscriptionCancelError: errorMessage(error) };
  }
}

/**
 * Applies an action to one user outside any batch, for a system action that keeps its own durable undo
 * record instead of the batch's short-lived one. `onApplied` runs in the same transaction, so that
 * record commits with the change or not at all. Returns null when the user needed no change; throws
 * when the user's transaction fails. Its after-commit steps must stay in sync with applyToUser's.
 * Subscriptions a ban action cancels after the commit are set on the returned snapshot.
 */
export async function applyActionToUser(
  userId: string,
  context: ApplyContext,
  deps: ApplyDeps,
  onApplied: (snapshot: UserUndoSnapshot) => Promise<void>
): Promise<UserUndoSnapshot | null> {
  const snapshot = await deps.withTransaction(async () => {
    const applied = await applySteps(userId, context, deps);
    if (applied) await onApplied(applied);
    return applied;
  });
  if (snapshot && (snapshot.banned || snapshot.apiKeys)) {
    // The action committed; a socket teardown failure must not make the caller treat it as failed.
    try {
      await deps.endRealtimeConnections(userId);
    } catch (error) {
      deps.logger?.error('Ending realtime connections failed after a committed action', { userId, error });
    }
  }
  const { type } = context.action;
  if (!isBanAction(type)) return snapshot;
  // As applyToUser: also for a user already suspended (null snapshot), so an older ban is caught up.
  const user = await deps.db.findUser(userId).catch((error: unknown) => {
    deps.logger?.error('Reading the user to cancel subscriptions failed after a committed action', { userId, error });
    return null;
  });
  if (!user) return snapshot;
  const { subscriptionCancelError } = await cancelSubscriptionsOf(user, type, context, deps, snapshot ?? {});
  if (subscriptionCancelError) {
    deps.logger?.error('Subscription cancel failed after a committed action', { userId, subscriptionCancelError });
  }
  return snapshot;
}

/** Replays a finished batch with the same idempotency key, or refuses one still running. */
function replay(existing: unknown): AdminUsersBulkResult {
  if (isDoneEntry(existing)) return existing.result;
  throw new ConflictError('This bulk action is already running. Wait for it to finish.');
}

/**
 * Runs a confirmed bulk action. The target is resolved again and must still be exactly the users the
 * admin confirmed (count and cohort hash); each user is its own transaction, so a failure rolls back
 * only that user. Users run in chunks; after each chunk the undo record is rewritten to cover every
 * committed user, and once the time budget is spent no new chunk starts and the result is `partial`.
 * The idempotency key makes a retried request return the first result instead of acting twice.
 */
export async function executeAdminUsersBulk(
  request: AdminUsersBulkExecuteRequest,
  actor: ExecuteActor,
  deps: ExecuteDeps
): Promise<AdminUsersBulkResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().getTime();
  const batchId = (deps.newBatchId ?? randomUUID)();
  const idemKey = idempotencyKey(actor.id, request.idempotencyKey);
  const claim = await deps.store.claimDedup(idemKey, { state: 'running', batchId }, IDEMPOTENCY_TTL_MS);
  if (!claim.claimed) return replay(claim.existingData);

  let users: BulkUser[];
  let blockedDomains: string[];
  try {
    users = await confirmedCohort(request, actor, deps, new Date(startedAt));
    // Before any user, so no new account can sign up on these domains while the batch runs.
    blockedDomains = blocksEmailDomains(request.action) ? await blockDomainsOf(users, batchId, deps) : [];
  } catch (error) {
    // Nothing was touched (the domain write is one transaction), so release the key and let the admin retry with it.
    await deps.store.casDeleteDedup(idemKey, 'batchId', batchId).catch((releaseError: unknown) => {
      deps.logger?.error('Failed to release a users bulk idempotency key', { idemKey, error: releaseError });
    });
    throw error;
  }

  const deadline = startedAt + (deps.budgetMs ?? EXECUTE_BUDGET_MS);
  const context: ApplyContext = {
    action: request.action,
    actorId: actor.id,
    creditBalances: actor.creditBalances,
    reason: request.reason,
    batchId,
    cancelDeadline: deadline + SUBSCRIPTION_CANCEL_GRACE_MS,
  };
  const snapshots: UserUndoSnapshot[] = [];
  const failed: AdminUsersBulkResult['failed'] = [];
  // Applied or skipped (already in the action's state): the accounts a grade may name.
  const inTargetState: string[] = [];
  const subscriptionCancelFailures: AdminUsersBulkResult['subscriptionCancelFailures'] = [];
  // Subscriptions canceled for skipped (already suspended) users, which have no undo snapshot.
  const skippedCancellations: { userId: string; subscriptionIds: string[] }[] = [];
  let attempted = 0;
  const undoRecord = () => ({
    batchId,
    adminId: actor.id,
    action: request.action.type,
    users: snapshots,
    blockedDomains,
  });
  let undoExpiresAt = new Date(startedAt).toISOString();
  // Undoable even when every user is skipped, so the domains this batch blocked can be released.
  if (blockedDomains.length > 0) undoExpiresAt = await storeUndoRecord(undoRecord(), now(), deps);
  // The first chunk always runs, so every batch makes progress however slow the database is.
  while (attempted < users.length && (attempted === 0 || now().getTime() < deadline)) {
    const chunk = users.slice(attempted, attempted + USERS_BULK_CONCURRENCY);
    const outcomes = await Promise.all(chunk.map(user => applyToUser(user, context, deps)));
    attempted += chunk.length;
    let changed = false;
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === 'applied') {
        snapshots.push(outcome.snapshot);
        inTargetState.push(outcome.snapshot.userId);
        changed = true;
        if (outcome.subscriptionCancelError) {
          subscriptionCancelFailures.push({ userId: outcome.snapshot.userId, error: outcome.subscriptionCancelError });
        }
      } else if (outcome.status === 'failed') failed.push({ userId: outcome.userId, error: outcome.error });
      else {
        const userId = chunk[index].id;
        inTargetState.push(userId);
        if (outcome.canceledSubscriptions) {
          skippedCancellations.push({ userId, subscriptionIds: outcome.canceledSubscriptions });
        }
        if (outcome.subscriptionCancelError) {
          subscriptionCancelFailures.push({ userId, error: outcome.subscriptionCancelError });
        }
      }
    }
    if (changed) {
      undoExpiresAt = await storeUndoRecord(undoRecord(), now(), deps);
    }
  }

  const remaining = users.length - attempted;
  const detectionGrade = await gradeDetectionsOf(
    request,
    {
      batchId,
      actorId: actor.id,
      inTargetState,
      // The grading writes run after the users, so they keep to the same request-timeout bound.
      withinBudget: remaining === 0 && now().getTime() < deadline + SUBSCRIPTION_CANCEL_GRACE_MS,
    },
    deps
  );
  const canceledSubscriptions = [
    ...snapshots.flatMap(s =>
      s.canceledSubscriptions ? [{ userId: s.userId, subscriptionIds: s.canceledSubscriptions }] : []
    ),
    ...skippedCancellations,
  ];
  const result: AdminUsersBulkResult = {
    batchId,
    applied: snapshots.length,
    committedUserIds: snapshots.map(snapshot => snapshot.userId),
    skipped: attempted - snapshots.length - failed.length,
    failed,
    partial: remaining > 0,
    remaining,
    undoExpiresAt,
    blockedDomains,
    canceledSubscriptions: canceledSubscriptions.reduce((sum, entry) => sum + entry.subscriptionIds.length, 0),
    subscriptionCancelFailures,
    ...(detectionGrade ? { detectionGrade } : {}),
  };

  const stored = await deps.store
    .casUpdateDedup(idemKey, 'batchId', batchId, { state: 'done', batchId, result })
    .catch((error: unknown) => {
      deps.logger?.error('Failed to store a users bulk result for replay', { idemKey, error });
      return false;
    });
  if (!stored) deps.logger?.error('Users bulk idempotency entry was lost before completion', { idemKey });

  await deps
    .auditSummary({
      summary:
        `bulk ${request.action.type}: ${result.applied} applied, ${result.skipped} skipped, ${failed.length} failed` +
        (result.partial ? `, ${remaining} not attempted (time budget)` : '') +
        (blockedDomains.length > 0 ? `, ${blockedDomains.length} email domain(s) blocked` : '') +
        (result.canceledSubscriptions > 0 ? `, ${result.canceledSubscriptions} Stripe subscription(s) canceled` : '') +
        (subscriptionCancelFailures.length > 0
          ? `, ${subscriptionCancelFailures.length} user(s) with subscriptions not canceled`
          : ''),
      details: {
        batchId,
        target: request.target,
        action: request.action,
        applied: result.applied,
        skipped: result.skipped,
        partial: result.partial,
        remaining,
        blockedDomains,
        canceledSubscriptions,
        subscriptionCancelFailures,
        ...(detectionGrade ? { detectionGrade } : {}),
        // A failed user's own entry rolled back with it, so this is the only record of the failure.
        failed,
      },
    })
    .catch((error: unknown) =>
      deps.logger?.error('[ADMIN_AUDIT_WRITE_FAILED]', { action: 'user.bulk.executed', error })
    );

  return result;
}

/**
 * Grades the request's detections once the batch has run, each only if it names an account that ended
 * in the requested state. Skipped when no account did (every attempted user failed), since then nothing
 * confirmed the abuse; reported as not graded when the batch ran out of time, so a re-run grades them.
 * Never throws: the users are committed, so a grading failure is reported, not raised.
 */
async function gradeDetectionsOf(
  request: AdminUsersBulkExecuteRequest,
  {
    batchId,
    actorId,
    inTargetState,
    withinBudget,
  }: { batchId: string; actorId: string; inTargetState: string[]; withinBudget: boolean },
  deps: Pick<ExecuteDeps, 'gradeDetections' | 'logger'>
): Promise<AdminUsersBulkResult['detectionGrade']> {
  const items = request.detectionGrade?.items;
  if (!items || !gradesDetections(request.action) || inTargetState.length === 0) return undefined;
  if (!withinBudget) return { graded: 0, notGraded: items.length };
  try {
    return await deps.gradeDetections({
      items,
      userIds: inTargetState,
      reason: request.reason,
      reviewerId: actorId,
      batchId,
    });
  } catch (error) {
    deps.logger?.error('Users bulk detection grading failed after the batch committed', { batchId, error });
    return { graded: 0, notGraded: items.length, failed: true };
  }
}

async function blockDomainsOf(users: readonly BulkUser[], batchId: string, deps: ExecuteDeps): Promise<string[]> {
  const { owned } = emailDomainsOf(users);
  return owned.length > 0 ? deps.blockEmailDomains(owned, batchId) : [];
}

/** Re-resolves the target and refuses anything but the exact cohort the admin confirmed. */
export async function confirmedCohort(
  request: AdminUsersBulkExecuteRequest,
  actor: ExecuteActor,
  deps: ResolveDeps,
  at: Date
): Promise<BulkUser[]> {
  const cohort = await resolveAdminUsersBulk(request.target, actor.selfIds, deps, at, {
    actorIsFullAdmin: actor.fullAdmin === true,
  });
  if (cohort.overCap) {
    throw new BadRequestError(
      `A bulk action can act on at most ${ADMIN_USERS_BULK_MAX} users. Narrow the selection and try again.`
    );
  }
  if (cohort.eligible.length !== request.expectedCount || cohortHashOf(cohort.eligible) !== request.cohortHash) {
    throw new ConflictError('The matching users changed; review again.', {
      expectedCount: request.expectedCount,
      eligible: cohort.eligible.length,
    });
  }
  if (exceedsCreditTotal(netCreditsAdded(request.action, cohort.eligible))) {
    throw new BadRequestError(
      `A bulk action can add at most ${ADMIN_USERS_BULK_MAX_CREDIT_TOTAL} credits in total. Lower the amount or narrow the selection.`
    );
  }
  return cohort.eligible;
}

/**
 * Writes (or rewrites) the batch's undo record to cover every user committed so far. Returns the
 * undo deadline, or `at` when the record could not be written, so the client never offers an undo
 * that cannot run.
 */
async function storeUndoRecord(
  record: Omit<UndoRecord, 'undoExpiresAt'>,
  at: Date,
  deps: ExecuteDeps
): Promise<string> {
  const undoExpiresAt = new Date(at.getTime() + ADMIN_USERS_BULK_UNDO_WINDOW_MS).toISOString();
  try {
    await deps.store.createOrUpdate({
      key: undoKey(record.batchId),
      result: { ...record, undoExpiresAt } satisfies UndoRecord,
      expiresAt: new Date(at.getTime() + UNDO_RECORD_TTL_MS),
    });
    return undoExpiresAt;
  } catch (error) {
    deps.logger?.error('Failed to store a users bulk undo record', { batchId: record.batchId, error });
    return at.toISOString();
  }
}
