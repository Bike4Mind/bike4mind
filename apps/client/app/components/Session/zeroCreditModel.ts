import { signupReviewSubject, type SignupReviewHold } from '@client/app/utils/onboarding';

/** Why the balance is 0, in one sentence for the out-of-credits block. */
export function zeroCreditReason({
  awaitingVerification,
  heldForReview,
  personal,
}: {
  awaitingVerification: boolean;
  /** Verified, with the starter grant held by a review. Never true together with awaitingVerification. */
  heldForReview?: SignupReviewHold | null;
  /** The spent balance is the user's own, not an organization's. */
  personal: boolean;
}): string {
  if (!personal) return 'Your organization has used all of its credits.';
  if (awaitingVerification) return 'Your free credits are held until you verify your email.';
  if (heldForReview) return `Your free credits are on hold while we review ${signupReviewSubject(heldForReview)}.`;
  return "You've used all of your credits.";
}
