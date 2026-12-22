import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IUserSubscription } from '@bike4mind/server-utils/lib/userSubscriptions/types';
import ProfileDetailTabContent from './ProfileDetailTabContent';

/**
 * The subscription line in the profile is the second surface that has to show a
 * delinquent plan as such, and the only one that picks WHICH row is the user's plan
 * out of an unsorted list. Both decisions are invisible to the rest of the suite:
 * the tab is stubbed out by the one test that reaches the profile screen.
 */

const refreshUser = vi.fn();
const stripePortalMutate = vi.fn();

let subscriptions: IUserSubscription[] = [];
let seatPlan: null | { organizationId: string; organizationName: string; planName: string } = null;

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({
    currentUser: { id: 'user_1', currentCredits: 0, showCreditsUsed: false, currentStorageSize: 0, storageLimit: 0 },
    refreshUser,
  }),
}));

vi.mock('@client/app/hooks/data/subscriptions', () => ({
  useGetSubscriptions: () => ({ data: subscriptions, isPending: false }),
  useGetSeatPlan: () => ({ data: seatPlan, isLoading: false }),
}));

vi.mock('@client/app/hooks/data/stripe', () => ({
  useGetSubscriptionPlans: () => ({ data: [], isPending: false }),
  useStripePortal: () => ({ mutate: (...args: unknown[]) => stripePortalMutate(...args), isPending: false }),
}));

vi.mock('@client/app/hooks/data/user', () => ({
  useToggleShowCreditsUsed: () => ({ mutate: vi.fn() }),
}));

// Children that drag in the editor, the collection browser or another modal; irrelevant
// to the subscription line and expensive to mount.
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@client/app/components/profile/ProfileDetailSection', () => ({ default: () => null }));
vi.mock('@client/app/components/profile/ChangeEmailCard', () => ({ default: () => null }));
vi.mock('@client/app/components/subscription/CreditsModal', () => ({ default: () => null }));
vi.mock('@client/app/components/subscription/SubscriptionModal', () => ({ default: () => null }));
vi.mock('@client/app/components/common/StorageBreakdown', () => ({ default: () => null }));
vi.mock('@client/app/components/ProfileModal/SectionContainer', () => ({
  default: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const subRow = (overrides: Partial<IUserSubscription> = {}) =>
  ({
    subscriptionId: 'sub_1',
    priceId: 'price_pro',
    status: 'active',
    canceledAt: null,
    periodStartsAt: new Date('2026-01-01T00:00:00Z'),
    periodEndsAt: new Date('2026-02-01T00:00:00Z'),
    ...overrides,
  }) as unknown as IUserSubscription;

const renderTab = () =>
  render(
    <TestWrapper>
      <ProfileDetailTabContent />
    </TestWrapper>
  );

describe('ProfileDetailTabContent subscription line', () => {
  beforeEach(() => {
    subscriptions = [];
    seatPlan = null;
    stripePortalMutate.mockReset();
    sessionStorage.clear();
  });

  it('shows a Team seat instead of None, with no upgrade offer', () => {
    seatPlan = { organizationId: 'org-1', organizationName: 'Acme', planName: 'Team' };

    renderTab();

    expect(screen.getByText('Team')).toBeInTheDocument();
    expect(screen.getByTestId('profile-seat-plan-detail')).toHaveTextContent('profile.seat_plan_via');
    expect(screen.queryByTestId('subscription-upgrade-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('subscription-corner-btn')).not.toBeInTheDocument();
  });

  it('keeps showing and managing a personal plan held alongside a seat', () => {
    subscriptions = [subRow()];
    seatPlan = { organizationId: 'org-1', organizationName: 'Acme', planName: 'Team' };

    renderTab();

    expect(screen.queryByTestId('profile-seat-plan-detail')).not.toBeInTheDocument();
    expect(screen.getByTestId('subscription-corner-btn')).toBeInTheDocument();
  });

  it('tells a delinquent user their payment failed instead of when the plan renews', () => {
    subscriptions = [subRow({ status: 'past_due' })];

    renderTab();

    expect(screen.getByText('subscriptions.payment_issue')).toBeInTheDocument();
    expect(screen.queryByText('subscriptions.renews_on')).not.toBeInTheDocument();
  });

  it('shows the active plan, not the stale delinquent row, when the user holds both', () => {
    // /api/subscriptions/own is an unsorted find, so the leftover past_due row can come
    // first. Displaying it would report a payment failure for a plan that is healthy.
    subscriptions = [subRow({ subscriptionId: 'sub_stale', status: 'past_due' }), subRow({ status: 'active' })];

    renderTab();

    expect(screen.queryByText('subscriptions.payment_issue')).not.toBeInTheDocument();
    expect(screen.getByText('subscriptions.renews_on')).toBeInTheDocument();
  });

  it('names Professional, not a K2 Plus held beside it, whichever comes first', () => {
    subscriptions = [
      subRow({ subscriptionId: 'sub_k2', priceId: 'price_test_k2plus_monthly' }),
      subRow({ priceId: 'price_test_professional' }),
    ];

    renderTab();

    expect(screen.getByText('Professional')).toBeInTheDocument();
    expect(screen.queryByText('K2 Plus')).not.toBeInTheDocument();
  });

  it('sends a delinquent user to the Stripe portal, where they can fix the card or cancel', async () => {
    // The whole reason the picker is non-terminal: this button is the only route to
    // the portal, and the portal is the only place a delinquent user can act. If the
    // selection went back to active-only, `subscription` would be undefined and the
    // click would open the upgrade modal instead - so assert the mutation, not the copy.
    subscriptions = [subRow({ status: 'past_due' })];

    renderTab();
    await userEvent.setup({ delay: null }).click(screen.getByTestId('subscription-corner-btn'));

    expect(stripePortalMutate).toHaveBeenCalledWith(
      { ownerType: 'User', ownerId: 'user_1' },
      expect.objectContaining({ onSuccess: expect.any(Function) })
    );
  });

  it('returns the user to the exact page they left, query string included', async () => {
    subscriptions = [subRow({ status: 'active' })];
    window.history.replaceState({}, '', '/notebooks?view=grid');

    renderTab();
    await userEvent.setup({ delay: null }).click(screen.getByTestId('subscription-corner-btn'));
    stripePortalMutate.mock.calls[0][1].onSuccess();

    expect(sessionStorage.getItem('__stripe_return')).toBe('/notebooks?view=grid');
  });

  it('opens the upgrade modal instead of the portal when the user has no plan', async () => {
    subscriptions = [];

    renderTab();
    await userEvent.setup({ delay: null }).click(screen.getByTestId('subscription-corner-btn'));

    expect(stripePortalMutate).not.toHaveBeenCalled();
  });
});

describe('ProfileDetailTabContent credit usage switch', () => {
  it('names the switch with the words shown beside it', () => {
    renderTab();

    expect(screen.getByRole('switch', { name: 'Display credit usage in replies' })).toBeTruthy();
  });
});
