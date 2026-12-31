import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IUserSubscription } from '@bike4mind/server-utils/lib/userSubscriptions/types';
import { useUser } from '@client/app/contexts/UserContext';
import { takeUpgradeReturn, UPGRADE_MODEL_STATE_KEY } from '@client/app/utils/upgradeReturn';
import SubscribeButton from './SubscribeButton';

const subscribeMutate = vi.fn();
const cancelMutate = vi.fn();
const changeMutate = vi.fn();

vi.mock('@client/app/hooks/data/subscriptions', () => ({
  useSubscribePlan: () => ({ mutate: (...args: unknown[]) => subscribeMutate(...args), isPending: false }),
  useCancelSubscription: () => ({ mutate: (...args: unknown[]) => cancelMutate(...args), isPending: false }),
  useChangeSubscription: () => ({ mutate: (...args: unknown[]) => changeMutate(...args), isPending: false }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

/**
 * The button reads only these fields; the mongo document plumbing the interface
 * carries is irrelevant to what it renders.
 */
const subRow = (overrides: Partial<IUserSubscription> = {}) =>
  ({
    subscriptionId: 'sub_1',
    priceId: 'price_pro',
    status: 'active',
    canceledAt: null,
    periodStartsAt: new Date('2026-01-01T00:00:00Z'),
    // Midday UTC so the formatted local date stays February 1 across every
    // timezone this suite runs under (including America/Los_Angeles and
    // Pacific/Auckland), not just UTC.
    periodEndsAt: new Date('2026-02-01T10:00:00Z'),
    ...overrides,
  }) as unknown as IUserSubscription;

const renderButton = (
  subscriptions: IUserSubscription[],
  priceId = 'price_pro',
  planName?: string,
  resumeChat = false
) =>
  render(
    <TestWrapper>
      <SubscribeButton
        priceId={priceId}
        cancellableSubscriptions={subscriptions}
        planName={planName}
        resumeChat={resumeChat}
      />
    </TestWrapper>
  );

describe('SubscribeButton', () => {
  beforeEach(() => {
    subscribeMutate.mockReset();
    cancelMutate.mockReset();
    changeMutate.mockReset();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/');
    useUser.setState({ currentUser: null });
  });

  it.each([
    ['no plan', [] as IUserSubscription[], 'Subscribe to Professional'],
    ['this plan', [subRow()], 'Cancel Professional subscription'],
    ['another plan', [subRow({ priceId: 'price_other' })], 'Change subscription to Professional'],
  ])('names the plan it acts on for a screen reader (holding %s)', (_label, subs, name) => {
    renderButton(subs, 'price_pro', 'Professional');

    expect(screen.getByRole('button', { name })).toBeEnabled();
  });

  // The issue's repro, as far as this component is concerned: a dunned row in the list
  // has to offer Cancel. The button is deliberately status-agnostic - it decides on
  // priceId alone, and it is the parent that filters the list down to non-terminal rows.
  // So this pins "the button does the right thing GIVEN a dunned row"; that the modal
  // actually supplies one is pinned in SubscriptionModal.test.tsx.
  it.each(['past_due', 'unpaid'] as const)('offers Cancel for a %s row and cancels that plan', async status => {
    renderButton([subRow({ status })]);

    await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: 'Cancel Subscription' }));

    expect(cancelMutate).toHaveBeenCalledWith('price_pro');
  });

  it('offers Subscribe when there is nothing cancellable', () => {
    renderButton([]);

    expect(screen.getByRole('button', { name: 'Subscribe' })).toBeEnabled();
  });

  it.each(['model picker', 'ordinary Billing', 'another account', 'different Billing entry'])(
    'scopes the checkout to the account and Billing entry at click time (%s)',
    async entry => {
      const pathname = '/notebooks/chat-1';
      const callback = pathname + '?billing=plans';
      const model = { id: 'opus', name: 'Opus', sessionId: 'chat-1' };
      const currentUser = { id: 'u1' } as ReturnType<typeof useUser.getState>['currentUser'];
      useUser.setState({ currentUser });
      window.history.replaceState(
        {
          __TSR_key: 'billing-1',
          ...(entry === 'ordinary Billing'
            ? {}
            : {
                [UPGRADE_MODEL_STATE_KEY]: { ...model, userId: 'u1', at: Date.now() },
              }),
        },
        '',
        callback
      );
      renderButton([], 'price_pro', 'Professional', true);
      await userEvent.click(screen.getByRole('button', { name: 'Subscribe to Professional' }));

      const options = subscribeMutate.mock.calls[0][1] as {
        onSuccess: (data: { sessionUrl: string; checkoutSessionId: string }) => void;
      };
      if (entry === 'another account') useUser.setState({ currentUser: null });
      if (entry === 'different Billing entry') window.history.replaceState({ __TSR_key: 'billing-2' }, '', callback);
      // jsdom only supports same-document navigation.
      options.onSuccess({ sessionUrl: '#checkout', checkoutSessionId: 'cs_test_1' });

      const checkout = takeUpgradeReturn('cs_test_1', pathname);
      if (entry === 'another account' || entry === 'different Billing entry') {
        expect(window.location.hash).toBe('');
        expect(checkout).toBeNull();
      } else {
        expect(window.location.hash).toBe('#checkout');
        expect(checkout).toMatchObject({ userId: 'u1', model: entry === 'model picker' ? model : null });
      }
    }
  );

  it('does not report a cancellation as a subscription purchase', async () => {
    const onSubscriptionChanged = vi.fn();
    render(
      <TestWrapper>
        <SubscribeButton
          priceId="price_pro"
          cancellableSubscriptions={[subRow()]}
          onSubscriptionChanged={onSubscriptionChanged}
        />
      </TestWrapper>
    );
    await userEvent.click(screen.getByRole('button', { name: 'Cancel Subscription' }));
    expect(cancelMutate).toHaveBeenCalledWith('price_pro');
    expect(onSubscriptionChanged).not.toHaveBeenCalled();
  });

  it('notifies an in-place subscription change only after success', async () => {
    const onSubscriptionChanged = vi.fn();
    render(
      <TestWrapper>
        <SubscribeButton
          priceId="price_other"
          cancellableSubscriptions={[subRow()]}
          onSubscriptionChanged={onSubscriptionChanged}
        />
      </TestWrapper>
    );
    await userEvent.click(screen.getByRole('button', { name: 'Change Subscription' }));
    expect(onSubscriptionChanged).not.toHaveBeenCalled();
    const options = changeMutate.mock.calls[0][1] as { onSuccess: () => void };
    options.onSuccess();
    expect(onSubscriptionChanged).toHaveBeenCalledTimes(1);
  });

  it('offers Change for another plan while the user keeps theirs', () => {
    renderButton([subRow({ status: 'active' })], 'price_other');

    expect(screen.getByRole('button', { name: 'Change Subscription' })).toBeEnabled();
    expect(cancelMutate).not.toHaveBeenCalled();
  });

  it('offers Subscribe to someone whose only active plan is a separate product off the plan ladder', () => {
    // The change route refuses a plan with no tier, so Change would be a dead end.
    renderButton([subRow({ priceId: 'price_test_k2plus_monthly' })]);

    expect(screen.getByRole('button', { name: 'Subscribe' })).toBeEnabled();
  });

  it('still offers Change when a ladder plan sits beside the separate product', () => {
    renderButton(
      [subRow({ priceId: 'price_test_k2plus_monthly' }), subRow({ priceId: 'price_test_professional' })],
      'price_other'
    );

    expect(screen.getByRole('button', { name: 'Change Subscription' })).toBeEnabled();
  });

  it('offers Subscribe, not Change, when the only plan the user holds is delinquent', () => {
    // The change affordance requires an active plan to change from, so this user gets
    // Subscribe. Subscribe is the truth - and is what they saw before the delinquent
    // row was included in this list.
    renderButton([subRow({ status: 'past_due' })], 'price_other');

    expect(screen.getByRole('button', { name: 'Subscribe' })).toBeEnabled();
  });

  it.each(['trialing', 'paused'] as const)(
    'offers Subscribe, not Change, when the only plan the user holds is %s',
    status => {
      // Same rule as the delinquent row: these are cancellable but not active, and
      // the button only offers Change against an active plan.
      renderButton([subRow({ status })], 'price_other');

      expect(screen.getByRole('button', { name: 'Subscribe' })).toBeEnabled();
    }
  );

  it('shows when a scheduled cancellation ends the plan instead of offering to cancel again', () => {
    renderButton([subRow({ status: 'active', canceledAt: new Date('2026-01-10T00:00:00Z') })]);

    expect(screen.getByRole('button', { name: /Subscription ends on February 1, 2026/ })).toBeDisabled();
  });

  it("cancels the live plan rather than showing the stale row's end date", async () => {
    // A period-end cancel followed by a re-subscribe can leave a canceledAt-bearing
    // past_due row beside the active one at the same price. First-match would render
    // that old row's end date and hide the cancel action from a paying user.
    renderButton([
      subRow({ status: 'past_due', subscriptionId: 'sub_stale', canceledAt: new Date('2026-01-10T00:00:00Z') }),
      subRow({ status: 'active', subscriptionId: 'sub_live' }),
    ]);

    await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: 'Cancel Subscription' }));

    expect(cancelMutate).toHaveBeenCalledWith('price_pro');
  });
});
