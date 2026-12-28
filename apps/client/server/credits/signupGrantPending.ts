import {
  isSignupGrantBlocked,
  PENDING_FREE_CREDITS_TAG,
  signupGrantHoldReasons,
  signupGrantDripOpen,
  signupGrantDripRemaining,
  signupGrantRemaining,
  type AdminSignupGrantActionState,
  type AdminSignupGrantPending,
  type IUserDocument,
} from '@bike4mind/common';
import { userService } from '@bike4mind/services';

type RewardTotals = Record<'held' | 'paused', { count: number; credits: number }>;

export type SignupGrantPendingInput = {
  user: userService.ClassifiableUser &
    Partial<Pick<IUserDocument, 'grantPackageId' | 'pendingCreditGrant' | 'signupGrantHeldAt' | 'signupInvite'>>;
  schedule: { dripCap: number; dailyCredits: number };
  rewards: RewardTotals;
  /** heldGrantUnlocksAfterPayment for this account (riskReviewAutoApproval.ts). */
  unlocksAfterPayment: boolean;
  /** Release-remaining is the one budget-exempt payout, so it needs `credits:adjust`, not just the read. */
  viewerCanRelease: boolean;
};

const iso = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const actionState = (verdict: userService.SignupGrantActionClass, permitted: boolean): AdminSignupGrantActionState =>
  verdict.eligible
    ? { available: true, reason: null, permitted }
    : { available: false, reason: verdict.reason, permitted };

/**
 * States isInviteBonusEligible (b4m-core/services/src/userService/inviteBonus.ts) refuses for good: no later
 * release can pay the bonus, so the panel reports it settled with none rather than pending.
 */
const inviteBonusUnpayable = (
  { signupGrant: grant, signupGrantAssessment: assessment, signupInvite: invite }: SignupGrantPendingInput['user'],
  dripCap: number
) => {
  if (!grant || grant.unlockForfeited) return true;
  if (!assessment) return grant.stage !== 'pending_email';
  if (assessment.credits !== grant.signupCredits) return true;
  // A referral bonus is retried only by a later paying release; orgInviteBonus.ts retries an organization one.
  return invite?.source !== 'organization' && !signupGrantDripOpen(grant) && signupGrantRemaining(grant, dripCap) === 0;
};

const reviewHold = ({
  user,
  unlocksAfterPayment,
}: Pick<SignupGrantPendingInput, 'user' | 'unlocksAfterPayment'>): AdminSignupGrantPending['reviewHold'] => {
  const { signupGrant: grant, signupGrantAssessment: assessment } = user;
  if (!grant || assessment?.band !== 'review' || grant.creditsReleased >= grant.signupCredits) return null;
  return {
    queued: userService.isSignupGrantHeldForReview(user),
    unlocksAfterPayment,
    reasons: signupGrantHoldReasons(assessment),
  };
};

const reducedReasons = ({
  signupGrant: grant,
  signupGrantAssessment: assessment,
}: SignupGrantPendingInput['user']): string[] | null =>
  grant?.stage === 'signup' && assessment?.band === 'reduced' && assessment.status === 'evaluated'
    ? signupGrantHoldReasons(assessment)
    : null;

/**
 * Everything the profile pending panel shows, read from the account and the live schedule only. Each action's
 * state comes from the same classifier the mutators and the bulk dry-run gate on, so the panel never offers
 * what the real run would refuse.
 */
export function buildSignupGrantPending({
  user,
  schedule,
  rewards,
  unlocksAfterPayment,
  viewerCanRelease,
}: SignupGrantPendingInput): AdminSignupGrantPending {
  const grant = user.signupGrant ?? null;
  const classify = (action: userService.SignupGrantAdminAction) =>
    userService.classifySignupGrantAction(user, action, schedule.dripCap);
  const heldTranche = !!user.signupGrantHeldReason && !!user.tags?.includes(PENDING_FREE_CREDITS_TAG);

  return {
    hasGrant: !!grant,
    source: grant ? (user.grantPackageId ? 'package' : 'default') : null,
    stage: grant?.stage ?? null,
    schedule: grant
      ? {
          signupCredits: grant.signupCredits,
          unlockCredits: grant.unlockCredits,
          received: grant.creditsReleased,
          dripped: grant.dripCredits ?? 0,
          dripCap: schedule.dripCap,
          dailyCredits: schedule.dailyCredits,
          remaining: signupGrantRemaining(grant, schedule.dripCap),
          dripRemaining: signupGrantDripOpen(grant) ? signupGrantDripRemaining(grant, schedule.dripCap) : 0,
        }
      : null,
    held: heldTranche
      ? {
          reason: user.signupGrantHeldReason ?? null,
          since: iso(user.signupGrantHeldAt),
          credits: user.pendingCreditGrant ?? 0,
        }
      : null,
    reviewHold: reviewHold({ user, unlocksAfterPayment }),
    reducedReasons: reducedReasons(user),
    heldUnlock: grant?.heldUnlock
      ? { reason: grant.heldUnlock.reason, releaseAt: iso(grant.heldUnlock.releaseAt) ?? '' }
      : null,
    forfeited: grant?.unlockForfeited
      ? { cause: grant.unlockForfeited.cause, at: iso(grant.unlockForfeited.at) ?? '' }
      : null,
    blocked: isSignupGrantBlocked(user) ? { at: iso(grant?.blocked?.at) ?? '' } : null,
    rewards: {
      queuedCount: rewards.held.count,
      queuedCredits: rewards.held.credits,
      pausedCount: rewards.paused.count,
      pausedCredits: rewards.paused.credits,
    },
    lastActivityCreditDay: grant?.lastDripDay ?? null,
    invite: user.signupInvite
      ? {
          source: user.signupInvite.source,
          bonusPaid: grant?.inviteBonusPaid ?? (inviteBonusUnpayable(user, schedule.dripCap) ? 0 : null),
        }
      : null,
    actions: {
      releaseHeld: actionState(classify('release_held'), true),
      releaseRemaining: actionState(classify('release_remaining'), viewerCanRelease),
      block: actionState(classify('block'), true),
      unblock: actionState(classify('unblock'), true),
    },
  };
}
