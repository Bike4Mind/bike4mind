import { Stack, Typography } from '@mui/joy';
import { signupGrantRemaining } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { useSignupGrantHold } from '@client/app/hooks/data/signupGrantHold';
import { useSignupGrantSchedule } from '@client/app/hooks/useSignupGrantSchedule';
import { advertisedDripCredits, unlockPathsCopy } from '@client/app/components/Session/newUserWelcomeModel';
import {
  isSignupGrantBudgetPaused,
  signupGrantLockedCopy,
  signupReviewHold,
  signupReviewSubject,
  SIGNUP_GRANT_HOLD_UNKNOWN_COPY,
  SIGNUP_GRANT_BUDGET_PAUSE_COPY,
} from '@client/app/utils/onboarding';

const formatUnlockDate = (date: Date | string) =>
  new Date(date).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export default function SignupGrantStatus() {
  const { currentUser } = useUser();
  const { dailyCredits, dripCap } = useSignupGrantSchedule();
  const minActiveSeconds = useGetSettingsValue('signupGrantActivityMinActiveSeconds');
  const paymentHoldHours = useGetSettingsValue('signupUnlockPaymentHoldHours');
  const { hold, isChecking, isError } = useSignupGrantHold();
  const grant = currentUser?.signupGrant;
  if (isSignupGrantBudgetPaused(currentUser)) {
    return (
      <Typography level="body-sm" data-testid="signup-grant-status">
        {SIGNUP_GRANT_BUDGET_PAUSE_COPY}
      </Typography>
    );
  }
  const reviewHold = signupReviewHold(currentUser);
  if (reviewHold) {
    return (
      <Typography level="body-sm" data-testid="signup-grant-under-review">
        Your free credits are on hold while we review {signupReviewSubject(reviewHold)}, which we do to keep free
        credits fair. You can keep using Bike4Mind in the meantime.
      </Typography>
    );
  }
  if (!grant || isChecking) return null;
  if (hold) {
    return (
      <Typography level="body-sm" data-testid="signup-grant-locked">
        {signupGrantLockedCopy(hold)}
      </Typography>
    );
  }
  if (isError) {
    return (
      <Typography level="body-sm" data-testid="signup-grant-unknown">
        {SIGNUP_GRANT_HOLD_UNKNOWN_COPY}
      </Typography>
    );
  }
  const remaining = signupGrantRemaining(grant, dripCap);
  return (
    <Stack spacing={1} data-testid="signup-grant-status">
      <Typography level="body-sm" data-testid="signup-grant-released">
        {grant.creditsReleased.toLocaleString('en-US')} signup credits released.
        {grant.inviteBonusPaid && grant.inviteBonusPaid > 0
          ? ` Plus a ${grant.inviteBonusPaid.toLocaleString('en-US')} invite bonus.`
          : ''}
        {remaining > 0
          ? ` ${remaining.toLocaleString('en-US')} more credits are still locked.`
          : ' Your signup grant is fully released.'}
        {grant.stage === 'pending_email' && ' Verify your email to release your signup tranche.'}
      </Typography>
      {remaining > 0 && grant.heldUnlock && (
        <Typography level="body-sm" data-testid="signup-grant-held-unlock">
          Your payment unlocked your bonus credits. They unlock on {formatUnlockDate(grant.heldUnlock.releaseAt)}, once
          the payment has settled.
        </Typography>
      )}
      {remaining > 0 && !grant.heldUnlock && (
        <Typography level="body-sm" data-testid="signup-grant-unlock-paths">
          {unlockPathsCopy(advertisedDripCredits({ dailyCredits, dripCap, grant }), minActiveSeconds, paymentHoldHours)}
        </Typography>
      )}
    </Stack>
  );
}
