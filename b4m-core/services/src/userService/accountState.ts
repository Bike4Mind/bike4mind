import {
  isActiveInterventionHold,
  type InterventionHold,
  type ISignupRiskScore,
  type HeldGrantPaidCredits,
  type IUserDeletion,
  type SignupGrant,
  type SignupGrantAssessment,
  type UserModerationStatus,
} from '@bike4mind/common';
import { isSignupGrantHeldForReview } from './signupRisk';

/** The conditions that make an account unusable. The order below is precedence. */
export type AccountBlockReason = 'banned' | 'disputePending' | 'suspended';

/**
 * The account-state fields the predicates read. A structural subset of `IUser` (loose optional
 * fields) so a full `IUserDocument`, a webhook's partial read, or a built `next` snapshot all fit.
 */
export interface AccountStateFields {
  isBanned?: boolean | null;
  /** Read only for the refusal's wording (accountSuspendedError), never for whether the account is blocked. */
  suspensionReasonCategory?: string | null;
  disputePending?: boolean | null;
  moderation?: { status?: UserModerationStatus | null } | null;
  /** Read only by isPersonaExpired, never by accountBlockReasons (an expired persona owes no billing action). */
  isPersona?: boolean | null;
  personaExpiresAt?: Date | string | null;
}

/**
 * The single source of truth for "this account is blocked".
 *
 * `suspend_pending` and `throttled` are deliberately NOT reasons: the former awaits a human's
 * confirmation and the latter is a rate limit, so neither is refused at key-use time. Both the
 * admin update and the Stripe dispute webhook derive their deactivation decision from this list,
 * and the use-time gate in `packages/server-utils/src/cli/auth.ts` must switch on it in the same order.
 */
export function accountBlockReasons(user: AccountStateFields): AccountBlockReason[] {
  const reasons: AccountBlockReason[] = [];
  if (user.isBanned) reasons.push('banned');
  if (user.disputePending) reasons.push('disputePending');
  if (user.moderation?.status === 'suspended') reasons.push('suspended');
  return reasons;
}

export const PERSONA_EXPIRED_MESSAGE = 'This test persona has expired.';

/**
 * A test persona past its personaExpiresAt. Checked at use time (assertAccountStateUsable) and at
 * sign-in (issueSessionForRequest), so expiry holds even when the persona sweep has not run yet.
 * A persona with no expiry counts as expired: the mint route always sets one.
 */
export function isPersonaExpired(user: AccountStateFields, now: Date = new Date()): boolean {
  if (user.isPersona !== true) return false;
  if (!user.personaExpiresAt) return true;
  const expiresMs = new Date(user.personaExpiresAt).getTime();
  return !Number.isFinite(expiresMs) || expiresMs <= now.getTime();
}

/**
 * True when `next` has any block reason `previous` lacks. Per-reason (not "was clear, now
 * blocked"): an already-banned user who is then disputed or suspended enters a new reason, and
 * their keys are deactivated again so anything minted in between is revoked.
 */
export function entersBlockedState(previous: AccountStateFields, next: AccountStateFields): boolean {
  const before = accountBlockReasons(previous);
  return accountBlockReasons(next).some(reason => !before.includes(reason));
}

/** The block reasons that end an account's billing: every one except the reversible dispute hold. */
export function suspensionReasons(user: AccountStateFields): AccountBlockReason[] {
  return accountBlockReasons(user).filter(reason => reason !== 'disputePending');
}

/**
 * True when the edit newly bans or suspends the account. A dispute flag alone does not count: it is
 * a reversible payment hold (a won dispute clears it), and the dispute webhook cancels nothing either.
 */
export function entersSuspension(previous: AccountStateFields, next: AccountStateFields): boolean {
  const before = suspensionReasons(previous);
  return suspensionReasons(next).some(reason => !before.includes(reason));
}

export const AI_ACCESS_REVOKED_MESSAGE =
  'AI features are disabled on your account by an administrator. Please contact support.';

export const AI_ACCESS_PENDING_REVIEW_MESSAGE =
  'AI features are temporarily unavailable while your account awaits review. You can still sign in and access your data. Please contact support to request a review.';

export const ACCOUNT_BANNED_MESSAGE = 'This account has been suspended. Please contact support.';

export const ACCOUNT_DISPUTE_PENDING_MESSAGE =
  'Your account is on hold pending a payment review. Please contact support.';

export const ACCOUNT_SUSPENDED_MESSAGE =
  'Your account is suspended for repeated content-policy violations. Please contact support to appeal.';

const BLOCK_REASON_MESSAGES: Record<AccountBlockReason, string> = {
  banned: ACCOUNT_BANNED_MESSAGE,
  disputePending: ACCOUNT_DISPUTE_PENDING_MESSAGE,
  suspended: ACCOUNT_SUSPENDED_MESSAGE,
};

/**
 * The user-facing refusal for a blocked account (ban, dispute pending, suspension), or null when it is not
 * blocked. The one predicate for "this account may not spend or buy": the AI gate below builds on it, and the
 * money-in routes refuse with it (apps/client/server/middlewares/refuseBlockedAccount.ts).
 */
export function accountBlockedMessage(user: AccountStateFields): string | null {
  const [reason] = accountBlockReasons(user);
  return reason ? BLOCK_REASON_MESSAGES[reason] : null;
}

export type AiAccessStateFields = AccountStateFields & {
  isModerated?: boolean | null;
  riskScore?: Pick<ISignupRiskScore, 'reviewState' | 'reviewCause'> | null;
  /** The rest decide whether a paid account may use AI during a grant hold; a read that omits them stays refused. */
  signupGrant?: SignupGrant | null;
  signupGrantAssessment?: SignupGrantAssessment | null;
  signupGrantHeldReason?: string | null;
  lastCreditsPurchasedAt?: Date | string | null;
  riskReviewReopenedAt?: Date | string | null;
  paymentRiskEventAt?: Date | string | null;
  deletion?: Pick<IUserDeletion, 'scheduledFor'> | null;
  interventionHolds?: InterventionHold[] | null;
};

export const AI_ACCESS_UNDER_REVIEW_MESSAGE =
  'AI features on this account are paused while it is reviewed. You can still sign in, export your data and use your API keys for everything else. Please contact support to request a review.';

export const AI_ACCESS_VERIFICATION_REQUIRED_MESSAGE =
  'AI features on this account are paused until it is verified. Follow the verification steps in your account settings, or contact support to verify another way. You can still sign in and access your data.';

/**
 * The refusal an active automated review or verify hold (apps/workers/src/security/autoContainment)
 * puts on AI use; null when there is none or every hold has expired. Review wins over verify.
 */
export function interventionHoldMessage(
  user: Pick<AiAccessStateFields, 'interventionHolds'>,
  now: Date
): string | null {
  const active = (user.interventionHolds ?? []).filter(hold => isActiveInterventionHold(hold, now));
  if (active.some(hold => hold.tier === 'review')) return AI_ACCESS_UNDER_REVIEW_MESSAGE;
  if (active.some(hold => hold.tier === 'verify')) return AI_ACCESS_VERIFICATION_REQUIRED_MESSAGE;
  return null;
}

export const AI_ACCESS_DELETION_PENDING_MESSAGE =
  'AI features are unavailable while your account is scheduled for deletion. Cancel the deletion to use them again.';

/**
 * The account has paid: a credit pack (the stamp is cleared by a full refund or lost dispute), or a paid plan
 * invoice, recorded as the held unlock that payment earned (stagedSignupGrant.ts). A verified card is not a payment.
 */
function hasPaid(user: AiAccessStateFields): boolean {
  const unlock = user.signupGrant?.heldUnlock?.reason;
  return !!user.lastCreditsPurchasedAt || unlock === 'subscription' || unlock === 'credit_purchase';
}

/** The signup grant policy's hold is the only thing keeping this review pending; any doubt is a no. */
function isReviewOnlyForGrantHold(user: AiAccessStateFields): boolean {
  return (
    user.riskScore?.reviewCause === 'grant_hold' &&
    isSignupGrantHeldForReview({
      signupGrant: user.signupGrant ?? undefined,
      signupGrantAssessment: user.signupGrantAssessment ?? undefined,
    }) &&
    !user.signupGrantHeldReason &&
    !user.signupGrant?.blocked &&
    !user.signupGrant?.unlockForfeited &&
    !user.riskReviewReopenedAt &&
    !user.paymentRiskEventAt &&
    user.moderation?.status !== 'suspend_pending'
  );
}

/**
 * The AI and credit-spend gate, behind createModelAdmission, assertAiAccessAllowed, reserveRequestCredits and
 * the worker handlers. A blocked account is refused here too, not only at sign-in: a queued job, a continuation
 * or an agent run outlives the request that authenticated it, and its user is reloaded rather than re-authed.
 * Review holds are separate from manual restrictions, so approval cannot undo an admin restriction.
 * A paid account whose review is only a signup grant hold may spend what it paid for; the grant stays unreleased.
 */
export function aiAccessDeniedMessage(user: AiAccessStateFields, now: Date = new Date()): string | null {
  return aiAccessDenial(user, hasPaid(user), now);
}

function aiAccessDenial(user: AiAccessStateFields, paid: boolean, now: Date): string | null {
  const blocked = accountBlockedMessage(user);
  if (blocked) return blocked;
  // A queued job or agent run outlives the request that froze the account, so it is refused here too.
  if (user.deletion?.scheduledFor) return AI_ACCESS_DELETION_PENDING_MESSAGE;
  if (isAiAccessRevoked(user)) return AI_ACCESS_REVOKED_MESSAGE;
  if (user.riskScore?.reviewState === 'pending' && !(paid && isReviewOnlyForGrantHold(user)))
    return AI_ACCESS_PENDING_REVIEW_MESSAGE;
  return interventionHoldMessage(user, now);
}

/** What paying does for an account whose signup grant is held (SignupGrantHoldResponse). */
export function heldGrantPaidCreditsState(user: AiAccessStateFields, now: Date = new Date()): HeldGrantPaidCredits {
  if (aiAccessDenial(user, true, now)) return 'blocked';
  return hasPaid(user) ? 'usable' : 'after_purchase';
}

/** Every refusal `aiAccessDeniedMessage` can return; must stay in sync with its branches. */
const AI_ACCESS_DENIED_MESSAGES: ReadonlySet<string> = new Set([
  ...Object.values(BLOCK_REASON_MESSAGES),
  AI_ACCESS_DELETION_PENDING_MESSAGE,
  AI_ACCESS_REVOKED_MESSAGE,
  AI_ACCESS_PENDING_REVIEW_MESSAGE,
  AI_ACCESS_UNDER_REVIEW_MESSAGE,
  AI_ACCESS_VERIFICATION_REQUIRED_MESSAGE,
]);

/**
 * True for the 403 an account that may not use AI gets from the gate (`assertAiAccessAllowed`,
 * `reserveRequestCredits`, `createModelAdmission`, which all throw `ForbiddenError(aiAccessDeniedMessage(user))`).
 * A background worker treats it as an expected, terminal outcome - acknowledge the message, fail the job, log
 * at warn - never as a fault to retry. Any other 403 is not this. Matched by shape rather than `instanceof`
 * so a second bundled copy of the error class still classifies.
 */
export function isAiAccessRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { statusCode?: unknown }).statusCode === 403 &&
    AI_ACCESS_DENIED_MESSAGES.has(error.message)
  );
}

/**
 * True when the admin "Moderate" action has revoked the user's AI access. Unlike
 * `accountBlockReasons`, this does not block sign-in or data access - only AI features. It is
 * independent of `moderation.status`: escalation never writes `isModerated` (see `setModerationStatus`).
 */
export function isAiAccessRevoked(user: { isModerated?: boolean | null }): boolean {
  return user.isModerated === true;
}
