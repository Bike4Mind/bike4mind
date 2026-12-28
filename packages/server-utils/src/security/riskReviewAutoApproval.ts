import {
  isSignupGrantBlocked,
  SignupRiskAutoApprovalSchema,
  type IUserDocument,
  type SignupRiskAutoApproval,
  type SignupRiskAutoApprovalPolicy,
  type SignupUnlockForfeitCause,
} from '@bike4mind/common';
import {
  adminAuditLogRepository,
  adminSettingsRepository,
  creditLotRepository,
  creditTransactionRepository,
  paymentAttemptRepository,
  shadowDetectionRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { adminAuditService, userService } from '@bike4mind/services';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { signupProtection } from '../auth/signupProtection';
import { loadCreditGrantPolicy, systemAuditActor } from '../utils/adminAudit';

/**
 * Approves a pending signup risk review on evidence an abuser cannot cheaply produce, so a
 * legitimate account is not held from AI access until an admin gets to it. Only ever moves pending
 * to approved (which an admin can reopen from the Risk review tab, after which these rules leave the
 * account to admins); never moves anything into pending, and no model verdict is evidence here. Rules and defaults: SignupRiskAutoApprovalSchema.
 * A settled payment also releases the signup tranche the grant policy held for review, before the approval;
 * the quiet-account rule never does. Triggers: the Stripe webhook after a payment succeeds, and an hourly sweep for windows and the
 * quiet-account rule (apps/workers/src/cron/signupGrantHeldRelease.ts). A refund, dispute or early
 * fraud warning reopens a settled-payment approval (paymentUnlockForfeit.ts).
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Settled payments checked per account, newest first; more than enough to find one on an unshared card. */
const PAYMENT_LOOKBACK = 50;

/** Stripe Radar's lowest `outcome.risk_level`; anything else (or no Radar assessment) does not qualify. */
const RADAR_NORMAL_RISK = 'normal';

const AUDIT_ACTOR = 'signup-risk-auto-approval';

const POLICY_REASONS: Readonly<Record<SignupRiskAutoApprovalPolicy, string>> = {
  settled_payment:
    'Successful card payment rated normal by Stripe Radar, on a card no other account paid with within the payment-attempt retention window',
  quiet_account: 'Account aged past the quiet-account rule with no new risk signals and no open detections',
};

export type RiskReviewAutoApprovalTrigger = 'stripe/webhook' | 'cron/signupGrantHeldRelease';

export type RiskReviewAutoApprovalOutcome =
  | { outcome: 'approved'; policy: SignupRiskAutoApprovalPolicy }
  /** The held tranche was paid and there was no pending review to approve. */
  | { outcome: 'grant_released' }
  | { outcome: 'skipped'; reason: 'not_pending' | 'reopened' | 'blocked' | 'grant_held' | 'no_evidence' };

const RULES_OFF: SignupRiskAutoApproval = SignupRiskAutoApprovalSchema.parse({
  settledPayment: { enabled: false },
  quietAccount: { enabled: false },
});

export async function loadRiskReviewAutoApprovalRules(): Promise<SignupRiskAutoApproval> {
  const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
  if (settings.signupRiskAutoApproval === undefined) return SignupRiskAutoApprovalSchema.parse({});
  // A stored value that no longer parses turns every rule off: approving is the direction a bad value must not take.
  return getSettingsValue('signupRiskAutoApproval', settings, RULES_OFF);
}

const anyRuleEnabled = (rules: SignupRiskAutoApproval) => rules.settledPayment.enabled || rules.quietAccount.enabled;

// A refund, dispute or early fraud warning stamps paymentRiskEventAt and forfeits payment unlocks
// (paymentUnlockForfeit.ts); either disqualifies the account from both rules, not only the payment one.
const isDisqualified = (user: IUserDocument) =>
  userService.accountBlockReasons(user).length > 0 || !!user.signupGrant?.unlockForfeited || !!user.paymentRiskEventAt;

/** Accounts these rules leave to admins, whatever the evidence. */
const isLeftToAdmins = (user: IUserDocument) => !!user.riskReviewReopenedAt || isDisqualified(user);

/**
 * Whether a payment can still release the signup tranche the grant policy holds on this account. The payment
 * itself is checked only once it settles (hasSettledPayment, and any other hold in releaseHeldGrant), so the
 * account and admin copy say it may unlock, never that it will.
 */
export const heldGrantUnlocksAfterPayment = (user: IUserDocument, rules: SignupRiskAutoApproval): boolean =>
  rules.settledPayment.enabled &&
  userService.isSignupGrantHeldForReview(user) &&
  !isSignupGrantBlocked(user) &&
  !isLeftToAdmins(user);

/**
 * Pays the tranche the grant policy held, the counterpart of the admin approve path
 * (apps/client/server/credits/riskReviewGrantRelease.ts): up to the full tranche, once, outside the daily
 * budget. Returns false when another hold (signup domain, campaign, intervention) still withholds it.
 */
async function releaseHeldGrant(
  user: IUserDocument,
  trigger: RiskReviewAutoApprovalTrigger,
  now: Date
): Promise<boolean> {
  const creditGrantPolicy = await loadCreditGrantPolicy();
  await userService.unlockSignupGrant(user.id, 'settled_payment', {
    db: {
      users: userRepository,
      signupProtection,
      adminSettings: adminSettingsRepository,
      creditTransactions: creditTransactionRepository,
      creditLots: creditLotRepository,
    },
    reason: POLICY_REASONS.settled_payment,
    validators: {
      // Runs inside the payout transaction, so a refund or a concurrent release landing meanwhile wins.
      settled_payment: async current =>
        !isLeftToAdmins(current) &&
        userService.isSignupGrantHeldForReview(current) && { cumulativeCredits: current.signupGrant.signupCredits },
    },
    audit: async ({ credits, creditTransactionId }) => {
      await adminAuditService.recordAdminAction(
        {
          action: 'user.credits.adjusted',
          actor: systemAuditActor(AUDIT_ACTOR),
          target: { kind: 'user', id: user.id, displayName: user.email ?? user.username ?? user.id },
          summary: 'released a signup grant held for risk review',
          reason: POLICY_REASONS.settled_payment,
          context: { source: 'worker', route: trigger },
          details: { credits, source: 'signup_unlock', policy: 'settled_payment' },
          related: creditTransactionId ? { creditTransactionId } : undefined,
          occurredAt: now,
        },
        { db: { adminAuditLog: adminAuditLogRepository }, creditGrantPolicy }
      );
    },
  });
  // Read back rather than trusting the paid amount: a concurrent release also ends the hold.
  const after = await userRepository.findById(user.id);
  return !!after && !userService.isSignupGrantHeldForReview(after);
}

async function hasSettledPayment(
  userId: string,
  rule: SignupRiskAutoApproval['settledPayment'],
  now: Date
): Promise<boolean> {
  // Counted over every retained attempt, not only the settled payments read below.
  const blocked = await paymentAttemptRepository.countRadarBlocked({ userId, ipHash: null, since: new Date(0) });
  if (blocked.account > 0) return false;
  const attempts = await paymentAttemptRepository.findSettledByUser(userId, {
    riskLevel: RADAR_NORMAL_RISK,
    succeededBefore: new Date(now.getTime() - rule.minPaymentAgeHours * HOUR_MS),
    limit: PAYMENT_LOOKBACK,
  });
  for (const attempt of attempts) {
    if (attempt.cardFingerprints.length === 0) continue;
    // A card shared across accounts is the farming pattern; a truncated count (null) is not proof of one owner.
    const accountCounts = await Promise.all(
      attempt.cardFingerprints.map(fingerprint => paymentAttemptRepository.countAccountsForCard(fingerprint))
    );
    if (accountCounts.every(count => count === 1)) return true;
  }
  return false;
}

async function isQuietAccount(
  user: IUserDocument,
  rule: SignupRiskAutoApproval['quietAccount'],
  now: Date
): Promise<boolean> {
  const riskScore = user.riskScore;
  if (!riskScore || riskScore.score > rule.maxScore) return false;
  if (now.getTime() - new Date(user.createdAt).getTime() < rule.minAccountAgeDays * DAY_MS) return false;
  // Every rescore follows a risk-relevant event (email verification, a new API key).
  if (now.getTime() - new Date(riskScore.computedAt).getTime() < rule.minQuietDays * DAY_MS) return false;
  return (await shadowDetectionRepository.countOpenForUser(user.id)) === 0;
}

async function findQualifyingPolicy(
  user: IUserDocument,
  rules: SignupRiskAutoApproval,
  now: Date
): Promise<SignupRiskAutoApprovalPolicy | null> {
  if (rules.settledPayment.enabled && (await hasSettledPayment(user.id, rules.settledPayment, now)))
    return 'settled_payment';
  if (rules.quietAccount.enabled && (await isQuietAccount(user, rules.quietAccount, now))) return 'quiet_account';
  return null;
}

/**
 * Approves the user's pending review when a rule's evidence holds, with a strict system-attributed
 * audit entry in the same transaction. A signup tranche held for review is paid first, on settled-payment
 * evidence only, so a failed approval leaves a pending account with nothing held, which the next run approves.
 * Throws on a database or audit failure.
 */
export async function autoApproveRiskReview(
  userId: string,
  {
    rules,
    trigger,
    now = new Date(),
  }: { rules: SignupRiskAutoApproval; trigger: RiskReviewAutoApprovalTrigger; now?: Date }
): Promise<RiskReviewAutoApprovalOutcome> {
  const user = await userRepository.findById(userId);
  const reviewState = user?.riskScore?.reviewState;
  const grantHeld = !!user && userService.isSignupGrantHeldForReview(user);
  // A held tranche can outlive its review (an approval that predates the hold), so it counts on its own.
  if (!user || (reviewState !== 'pending' && !grantHeld)) return { outcome: 'skipped', reason: 'not_pending' };
  if (user.riskReviewReopenedAt) return { outcome: 'skipped', reason: 'reopened' };
  if (isDisqualified(user)) return { outcome: 'skipped', reason: 'blocked' };
  const policy = await findQualifyingPolicy(user, rules, now);
  if (grantHeld && policy !== 'settled_payment') return { outcome: 'skipped', reason: 'grant_held' };
  if (!policy) return { outcome: 'skipped', reason: 'no_evidence' };
  if (grantHeld) {
    if (!(await releaseHeldGrant(user, trigger, now))) return { outcome: 'skipped', reason: 'grant_held' };
    if (reviewState !== 'pending') return { outcome: 'grant_released' };
  }

  const approved = await withTransaction(async () => {
    if (!(await userRepository.autoApproveRiskReview(userId, { policy, decidedAt: now }))) return false;
    await adminAuditService.recordAdminAction(
      {
        action: 'user.signup_risk.auto_approved',
        actor: systemAuditActor(AUDIT_ACTOR),
        target: { kind: 'user', id: userId, displayName: user.email ?? user.username ?? userId },
        summary: 'approved a flagged signup automatically',
        reason: POLICY_REASONS[policy],
        context: { source: 'worker', route: trigger },
        changes: [{ field: 'riskScore.reviewState', before: 'pending', after: 'approved' }],
        details: { policy, score: user.riskScore?.score ?? null },
        occurredAt: now,
      },
      { db: { adminAuditLog: adminAuditLogRepository } }
    );
    return true;
  });
  // The write re-checks state and disqualifiers, so a false here is a race lost to an admin or a block.
  return approved ? { outcome: 'approved', policy } : { outcome: 'skipped', reason: 'not_pending' };
}

/** The payment-event trigger: a no-op unless the user is pending or has a held tranche. Never throws; the sweep retries a miss. */
export async function autoApproveRiskReviewAfterPayment(userId: string, logger: Logger): Promise<void> {
  try {
    const user = await userRepository.findById(userId);
    if (!user) return;
    if (user.riskScore?.reviewState !== 'pending' && !userService.isSignupGrantHeldForReview(user)) return;
    const rules = await loadRiskReviewAutoApprovalRules();
    if (!rules.settledPayment.enabled) return;
    const result = await autoApproveRiskReview(userId, { rules, trigger: 'stripe/webhook' });
    logger.info('[RiskReviewAutoApproval] payment trigger', { userId, ...result });
  } catch (error) {
    logger.error('[RiskReviewAutoApproval] payment trigger failed', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export type RiskReviewAutoApprovalSweepResult = {
  scanned: number;
  approved: number;
  /** Held tranches paid on accounts with no pending review; one paid with an approval counts there. */
  grantsReleased: number;
  failed: number;
};

/**
 * Evaluates at most `maxUsers` pending reviews and held signup grants per run, least recently evaluated first, so a run cap
 * rotates through a queue larger than it. A per-user failure is counted, not thrown.
 */
export async function sweepRiskReviewAutoApprovals(
  logger: Pick<Logger, 'error'>,
  { maxUsers, pageSize = 100, now = new Date() }: { maxUsers: number; pageSize?: number; now?: Date }
): Promise<RiskReviewAutoApprovalSweepResult> {
  const result: RiskReviewAutoApprovalSweepResult = { scanned: 0, approved: 0, grantsReleased: 0, failed: 0 };
  const rules = await loadRiskReviewAutoApprovalRules();
  if (!anyRuleEnabled(rules)) return result;
  while (result.scanned < maxUsers) {
    const ids = await userRepository.findPendingRiskReviewIds({
      checkedBefore: now,
      limit: Math.min(pageSize, maxUsers - result.scanned),
      heldGrants: rules.settledPayment.enabled,
    });
    if (!ids.length) break;
    for (const userId of ids) {
      result.scanned++;
      try {
        const outcome = await autoApproveRiskReview(userId, { rules, trigger: 'cron/signupGrantHeldRelease', now });
        if (outcome.outcome === 'approved') result.approved++;
        if (outcome.outcome === 'grant_released') result.grantsReleased++;
      } catch (error) {
        result.failed++;
        logger.error('[RiskReviewAutoApproval] sweep failed for user', {
          userId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await userRepository.markRiskReviewAutoChecked(ids, now);
  }
  return result;
}

/**
 * Sends a settled-payment approval back to the review queue after a refund, dispute or early fraud
 * warning on the account, with a strict system-attributed audit entry, and leaves it to admins from
 * then on. Throws on failure so the webhook is retried; a replay is a no-op.
 */
export async function reopenSettledPaymentApproval(
  userId: string,
  cause: SignupUnlockForfeitCause,
  now: Date = new Date()
): Promise<boolean> {
  const user = await userRepository.findById(userId);
  if (user?.riskScore?.reviewState !== 'approved' || user.riskReviewAutoApproval?.policy !== 'settled_payment')
    return false;
  return withTransaction(async () => {
    if (!(await userRepository.reopenRiskAutoApproval(userId, 'settled_payment'))) return false;
    await adminAuditService.recordAdminAction(
      {
        action: 'user.signup_risk.reopened',
        actor: systemAuditActor(AUDIT_ACTOR),
        target: { kind: 'user', id: userId, displayName: user.email ?? user.username ?? userId },
        summary: 'reopened an automatic signup approval',
        reason: `Payment ${cause.replace(/_/g, ' ')} after an approval on settled payment evidence`,
        context: { source: 'worker', route: 'stripe/webhook' },
        changes: [{ field: 'riskScore.reviewState', before: 'approved', after: 'pending' }],
        details: { policy: 'settled_payment', cause },
        occurredAt: now,
      },
      { db: { adminAuditLog: adminAuditLogRepository } }
    );
    return true;
  });
}
