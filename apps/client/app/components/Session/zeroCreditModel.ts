import type { SignupGrantHold } from '@bike4mind/common';
import {
  signupGrantLockedCopy,
  signupReviewSubject,
  SIGNUP_GRANT_BUDGET_PAUSE_COPY,
  SIGNUP_GRANT_HOLD_UNKNOWN_COPY,
  type SignupReviewHold,
} from '@client/app/utils/onboarding';

/** Why the balance is 0, in one sentence for the out-of-credits block. */
export function zeroCreditReason({
  awaitingVerification,
  budgetPaused,
  heldForReview,
  lockedGrant,
  holdUnknown,
  personal,
}: {
  awaitingVerification: boolean;
  /** The daily budget pause is holding the starter grant. Never true together with heldForReview. */
  budgetPaused?: boolean;
  /** Verified, with the starter grant held by a review. Never true together with awaitingVerification. */
  heldForReview?: SignupReviewHold | null;
  /** The grant policy is holding the signup credits (useSignupGrantHold). */
  lockedGrant?: SignupGrantHold | null;
  /** Whether the grant policy holds them could not be loaded (useSignupGrantHold isError). */
  holdUnknown?: boolean;
  /** The spent balance is the user's own, not an organization's. */
  personal: boolean;
}): string {
  if (!personal) return 'Your organization has used all of its credits.';
  if (awaitingVerification) return 'Your free credits are held until you verify your email.';
  if (budgetPaused) return SIGNUP_GRANT_BUDGET_PAUSE_COPY;
  if (heldForReview) return `Your free credits are on hold while we review ${signupReviewSubject(heldForReview)}.`;
  if (lockedGrant) {
    // The balance is empty here, so credits already paid for are spent: only a new purchase would work.
    const paidCredits = lockedGrant.paidCredits === 'usable' ? 'after_purchase' : lockedGrant.paidCredits;
    return signupGrantLockedCopy({ ...lockedGrant, paidCredits });
  }
  if (holdUnknown) return SIGNUP_GRANT_HOLD_UNKNOWN_COPY;
  return "You've used all of your credits.";
}
