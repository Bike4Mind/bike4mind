import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { PENDING_FREE_CREDITS_TAG, type SignupGrant, type SignupGrantHold } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  grant: undefined as SignupGrant | undefined,
  held: undefined as 'budget_exhausted' | 'risk_review' | undefined,
  daily: 1000 as number | string | undefined,
  minSeconds: undefined as number | undefined,
  holdHours: undefined as number | undefined,
  emailVerified: undefined as boolean | undefined,
  tags: undefined as string[] | undefined,
  hold: null as SignupGrantHold | null,
  isChecking: false,
  isError: false,
}));
vi.mock('@client/app/hooks/data/signupGrantHold', () => ({
  useSignupGrantHold: () => ({ hold: h.hold, isChecking: h.isChecking, isError: h.isError }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({
    currentUser: {
      signupGrant: h.grant,
      signupGrantHeldReason: h.held,
      emailVerified: h.emailVerified,
      tags: h.tags,
    },
  }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: (key: string) =>
    key === 'signupGrantActivityMinActiveSeconds'
      ? h.minSeconds
      : key === 'signupUnlockPaymentHoldHours'
        ? h.holdHours
        : undefined,
  useSettingsFromServer: () => ({
    data: [
      { settingName: 'signupGrantDailyCredits', settingValue: h.daily },
      { settingName: 'signupGrantDripCap', settingValue: '9000' },
    ],
  }),
}));
import SignupGrantStatus from './SignupGrantStatus';
const theme = extendTheme({ ...getThemeConfig() });
const show = () =>
  render(
    <CssVarsProvider theme={theme}>
      <SignupGrantStatus />
    </CssVarsProvider>
  );

describe('signup grant status', () => {
  beforeEach(() => {
    h.daily = 1000;
    h.held = undefined;
    h.minSeconds = undefined;
    h.holdHours = undefined;
    h.emailVerified = undefined;
    h.tags = undefined;
    h.hold = null;
    h.isChecking = false;
    h.isError = false;
    h.grant = {
      stage: 'signup',
      signupCredits: 1000,
      unlockCredits: 9000,
      creditsReleased: 1000,
      nextCondition: 'verification',
    };
  });
  it('does not advertise a grant to existing accounts', () => {
    h.grant = undefined;
    show();
    expect(screen.queryByTestId('signup-grant-status')).toBeNull();
  });
  it('shows the locked amount and names every unlock path with its amount', () => {
    show();
    expect(screen.getByTestId('signup-grant-released')).toHaveTextContent('9,000 more credits are still locked');
    const paths = screen.getByTestId('signup-grant-unlock-paths');
    expect(paths).toHaveTextContent(
      'up to 1,000 credits for each day you have Bike4Mind open and in use for about 1 minute'
    );
    expect(paths).toHaveTextContent('when you subscribe');
    expect(paths).toHaveTextContent(
      'when you subscribe or verify a card, once that payment settles (usually within 3 days)'
    );
    expect(screen.getByTestId('signup-grant-status')).not.toHaveTextContent('eligibility');
  });
  it('states the invite bonus when one was paid', () => {
    h.grant = { ...h.grant!, inviteBonusPaid: 2000 };
    show();
    expect(screen.getByTestId('signup-grant-released')).toHaveTextContent(
      '1,000 signup credits released. Plus a 2,000 invite bonus. 9,000 more credits are still locked.'
    );
  });
  it('states no bonus when none was paid', () => {
    show();
    expect(screen.getByTestId('signup-grant-released')).not.toHaveTextContent('invite bonus');
    h.grant = { ...h.grant!, inviteBonusPaid: 0 };
    show();
    expect(screen.getAllByTestId('signup-grant-released')[1]).not.toHaveTextContent('invite bonus');
  });
  it('takes the settling wait from the payment hold setting, so it matches the held-unlock date', () => {
    h.holdHours = 24;
    show();
    expect(screen.getByTestId('signup-grant-unlock-paths')).toHaveTextContent(
      'once that payment settles (usually within 1 day)'
    );
  });
  it('omits the settling wait when the payment hold is disabled', () => {
    h.holdHours = 0;
    show();
    const paths = screen.getByTestId('signup-grant-unlock-paths');
    expect(paths).toHaveTextContent('all at once when you subscribe, or all at once when you verify a card.');
    expect(paths).not.toHaveTextContent('once that payment settles');
  });
  it('derives the minutes from the setting', () => {
    h.minSeconds = 1800;
    show();
    expect(screen.getByTestId('signup-grant-unlock-paths')).toHaveTextContent('for about 30 minutes');
  });
  it('omits the daily drip when a closed grant has an unlock pool of 0', () => {
    h.grant = { ...h.grant!, unlockCredits: 0, stage: 'unlocked', unlockedBy: 'card_verified', creditsReleased: 1000 };
    show();
    expect(screen.queryByTestId('signup-grant-unlock-paths')).toBeNull();
  });
  it('counts the live cap as still locked while the grant is open, as an unlock pays it', () => {
    h.grant = { ...h.grant!, unlockCredits: 0, creditsReleased: 1000 };
    show();
    expect(screen.getByTestId('signup-grant-released')).toHaveTextContent('9,000 more credits are still locked');
  });
  it('omits the daily drip once the account has dripped up to the cap', () => {
    h.grant = { ...h.grant!, dripCredits: 9000 };
    show();
    expect(screen.getByTestId('signup-grant-unlock-paths')).not.toHaveTextContent('each day');
  });
  it('shows the unlock date of a bonus held for a settling payment instead of the unlock paths', () => {
    const releaseAt = new Date('2026-11-02T08:45:00.000Z');
    h.grant = { ...h.grant!, heldUnlock: { reason: 'subscription', heldAt: new Date(), releaseAt } };
    show();
    const held = screen.getByTestId('signup-grant-held-unlock');
    expect(held).toHaveTextContent(
      `They unlock on ${releaseAt.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
    );
    expect(screen.queryByTestId('signup-grant-unlock-paths')).toBeNull();
  });
  it('says held credits are locked in place of the unlock paths and dates', () => {
    const heldUnlock = { reason: 'subscription' as const, heldAt: new Date(), releaseAt: new Date() };
    h.grant = { ...h.grant!, creditsReleased: 0, heldUnlock };
    h.hold = { unlocksAfterPayment: true, paidCredits: 'usable' };
    show();
    expect(screen.getByTestId('signup-grant-locked').textContent).toBe(
      'Your free credits are locked. Credits you paid for work now. Your free credits may unlock after your payment is verified. If you think this is a mistake, contact support.'
    );
    expect(screen.queryByTestId('signup-grant-status')).toBeNull();
  });
  it('claims nothing until it knows whether the credits are held', () => {
    h.isChecking = true;
    show();
    expect(screen.queryByTestId('signup-grant-status')).toBeNull();
    expect(screen.queryByTestId('signup-grant-locked')).toBeNull();
  });
  it('says the details could not load in place of the unlock paths', () => {
    h.isError = true;
    show();
    expect(screen.getByTestId('signup-grant-unknown')).toHaveTextContent('We could not load the details.');
    expect(screen.queryByTestId('signup-grant-status')).toBeNull();
  });
  it('has no eligibility-check button', () => {
    show();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it.each([[0], ['0'], [undefined]])('omits the daily drip when daily=%j', daily => {
    h.daily = daily;
    show();
    const paths = screen.getByTestId('signup-grant-unlock-paths');
    expect(paths).not.toHaveTextContent('each day');
    expect(paths).toHaveTextContent('when you subscribe');
  });
  it('drops the unlock paths once the grant is fully released', () => {
    h.grant = { ...h.grant!, creditsReleased: 10000, stage: 'unlocked', nextCondition: null };
    show();
    expect(screen.getByTestId('signup-grant-released')).toHaveTextContent('fully released');
    expect(screen.queryByTestId('signup-grant-unlock-paths')).toBeNull();
  });
  it('asks a pending account to verify its email', () => {
    h.grant = { ...h.grant!, stage: 'pending_email', creditsReleased: 0, nextCondition: 'email_verification' };
    show();
    expect(screen.getByTestId('signup-grant-released')).toHaveTextContent('Verify your email');
  });

  it('says free credits are being prepared while the daily budget holds the tranche', () => {
    h.held = 'budget_exhausted';
    h.grant = { ...h.grant!, stage: 'pending_email', creditsReleased: 0, nextCondition: 'email_verification' };
    show();
    expect(screen.getByTestId('signup-grant-status').textContent).toBe('Your free credits are being prepared.');
  });

  it('shows the held message for a flat-grant account with no staged grant', () => {
    h.held = 'budget_exhausted';
    h.grant = undefined;
    show();
    expect(screen.getByText('Your free credits are being prepared.')).toBeTruthy();
  });

  it('ignores a held flag once the tranche has been released', () => {
    h.held = 'budget_exhausted';
    show();
    expect(screen.queryByText('Your free credits are being prepared.')).toBeNull();
  });

  describe('held for review', () => {
    it('tells a verified account whose credits are still pending that they are being reviewed', () => {
      h.emailVerified = true;
      h.tags = [PENDING_FREE_CREDITS_TAG];
      h.grant = undefined;
      show();
      expect(screen.getByTestId('signup-grant-under-review')).toHaveTextContent(
        'Your free credits are on hold while we review new signups from your email domain'
      );
    });

    it('does not blame the email domain for a per-account risk review', () => {
      h.emailVerified = true;
      h.tags = [PENDING_FREE_CREDITS_TAG];
      h.held = 'risk_review';
      h.grant = undefined;
      show();
      const notice = screen.getByTestId('signup-grant-under-review');
      expect(notice).toHaveTextContent('Your free credits are on hold while we review your signup');
      expect(notice).not.toHaveTextContent('email domain');
    });

    it('keeps the budget copy when the daily budget is what holds the credits', () => {
      h.emailVerified = true;
      h.tags = [PENDING_FREE_CREDITS_TAG];
      h.held = 'budget_exhausted';
      h.grant = undefined;
      show();
      expect(screen.queryByTestId('signup-grant-under-review')).toBeNull();
      expect(screen.getByText('Your free credits are being prepared.')).toBeTruthy();
    });

    it('says nothing about a review to an account that still owes email verification', () => {
      h.emailVerified = false;
      h.tags = [PENDING_FREE_CREDITS_TAG];
      show();
      expect(screen.queryByTestId('signup-grant-under-review')).toBeNull();
    });
  });
});
