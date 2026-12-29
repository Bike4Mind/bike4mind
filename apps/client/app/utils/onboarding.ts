import { PENDING_FREE_CREDITS_TAG, type SignupGrantHold } from '@bike4mind/common';

/** Account-age and email-verification helpers shared by onboarding surfaces. */

/** Window during which a freshly created account is treated as "brand new". */
export const NEW_ACCOUNT_GRACE_MS = 10 * 60 * 1000; // 10 minutes

/**
 * True when the account was created within the grace window, used to give brand-new users a clean
 * first run. When `createdAt` is absent or unparseable this returns false, which is correct: an
 * account with no usable createdAt is not treated as brand-new (it has already lived past its first
 * in-memory session).
 */
export function isBrandNewAccount(
  createdAt: Date | string | number | null | undefined,
  now: number = Date.now(),
  graceMs: number = NEW_ACCOUNT_GRACE_MS
): boolean {
  if (!createdAt) return false;
  const createdMs = new Date(createdAt).getTime();
  if (!Number.isFinite(createdMs) || createdMs <= 0) return false;
  return now - createdMs < graceMs;
}

/** Interval between email-verification nags after a dismissal. */
export const EMAIL_VERIFICATION_NAG_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** localStorage key tracking the last dismissal timestamp (24h nag interval). */
export const EMAIL_VERIFICATION_DISMISSED_KEY = 'b4m_email_verification_dismissed_at';

/** localStorage key for permanent "don't show again" suppression. */
export const EMAIL_VERIFICATION_PERMANENT_DISMISS_KEY = 'b4m_email_verification_permanent_dismiss';

/**
 * True when the persistent email-verification nag should show, given the last dismissal timestamp
 * (as stored in localStorage). No prior dismissal: show; within the interval: suppress; past it:
 * show again. A malformed stored value is treated as "no dismissal" (show - naggy is acceptable).
 */
export function shouldShowVerificationNag(
  dismissedAtRaw: string | null,
  now: number = Date.now(),
  nagIntervalMs: number = EMAIL_VERIFICATION_NAG_INTERVAL_MS
): boolean {
  if (!dismissedAtRaw) return true;
  const dismissedAt = parseInt(dismissedAtRaw, 10);
  if (!Number.isFinite(dismissedAt)) return true;
  return now - dismissedAt >= nagIntervalMs;
}

/** Signed up openly and still owes email verification before the starter grant lands. */
export function isAwaitingEmailVerification(
  user: { emailVerified?: boolean | null; tags?: string[] | null } | null | undefined
): boolean {
  return user?.emailVerified === false && (user.tags ?? []).includes(PENDING_FREE_CREDITS_TAG);
}

/**
 * Verified, yet the starter grant is still pending: a signup domain hold or risk review is deciding it.
 * The daily budget pause shares the tag but has its own copy, so it is excluded here.
 */
export function isSignupGrantHeldForReview(
  user:
    { emailVerified?: boolean | null; tags?: string[] | null; signupGrantHeldReason?: string | null } | null | undefined
): boolean {
  return (
    user?.emailVerified === true &&
    (user.tags ?? []).includes(PENDING_FREE_CREDITS_TAG) &&
    user.signupGrantHeldReason !== 'budget_exhausted'
  );
}

/**
 * The daily budget pause is holding a signup grant that has not started releasing. Once a grant is past
 * `pending_email` some credits were released, so a zero balance then is spent, not paused.
 */
export function isSignupGrantBudgetPaused(
  user: { signupGrantHeldReason?: string | null; signupGrant?: { stage?: string | null } | null } | null | undefined
): boolean {
  return (
    user?.signupGrantHeldReason === 'budget_exhausted' &&
    (!user.signupGrant || user.signupGrant.stage === 'pending_email')
  );
}

/** Shown wherever the budget pause is explained, so the welcome card and the composer cannot drift. */
export const SIGNUP_GRANT_BUDGET_PAUSE_COPY = 'Your free credits are being prepared.';

/** Shown when the hold lookup failed, so neither the unlock steps nor a hold can be claimed. */
export const SIGNUP_GRANT_HOLD_UNKNOWN_COPY =
  'Some of your free credits are still locked. We could not load the details. Reload the page to try again.';

/** Shown wherever a signup grant hold is explained. It never says what was checked. */
export function signupGrantLockedCopy({ unlocksAfterPayment, paidCredits }: SignupGrantHold): string {
  const parts = ['Your free credits are locked.'];
  if (paidCredits === 'usable') {
    parts.push('Credits you paid for work now.');
    if (unlocksAfterPayment) parts.push('Your free credits may unlock after your payment is verified.');
  } else if (paidCredits === 'after_purchase') {
    parts.push('Credits you buy work right away.');
    if (unlocksAfterPayment) parts.push('Your free credits may unlock after your payment is verified.');
  } else if (unlocksAfterPayment) {
    parts.push('Buying credits or starting a plan may unlock them after the payment is verified.');
  }
  return [...parts, 'If you think this is a mistake, contact support.'].join(' ');
}

/** Which review is holding the starter grant: this account alone, or its email domain. */
export type SignupReviewHold = 'risk_review' | 'domain';

/** The review holding the starter grant, or null when none is. Domain holds carry no held reason of their own. */
export function signupReviewHold(
  user:
    { emailVerified?: boolean | null; tags?: string[] | null; signupGrantHeldReason?: string | null } | null | undefined
): SignupReviewHold | null {
  if (!isSignupGrantHeldForReview(user)) return null;
  return user?.signupGrantHeldReason === 'risk_review' ? 'risk_review' : 'domain';
}

/** What the review judges. A risk review judges this account alone, so blaming its email domain would be untrue. */
export function signupReviewSubject(hold: SignupReviewHold): string {
  return hold === 'risk_review' ? 'your signup' : 'new signups from your email domain';
}

export interface ResendVerificationError {
  response?: { status?: number; data?: { message?: string; isConfigError?: boolean } };
}

/** What to tell the user when POST /api/email/resend-verification fails. */
export function resendVerificationErrorMessage(error: ResendVerificationError): string {
  if (error.response?.status === 429) {
    return "You've reached the limit for resending verification emails. Please wait 15 minutes before trying again.";
  }
  if (error.response?.status === 503 && error.response?.data?.isConfigError) {
    return error.response.data.message || 'Email service is not configured.';
  }
  return error.response?.data?.message || 'Failed to send verification email. Please try again later.';
}
