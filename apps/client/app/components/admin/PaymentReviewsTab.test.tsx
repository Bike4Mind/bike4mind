import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { PaymentReviewListResponse, PaymentReviewRow } from '@client/app/hooks/data/paymentReviews';

const m = vi.hoisted(() => ({
  usePaymentReviews: vi.fn(),
  refetch: vi.fn(),
  search: {} as Record<string, unknown>,
  navigate: vi.fn(),
  currentUser: { isAdmin: true } as { isAdmin: boolean; adminPermissions?: string[] },
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: m.currentUser }) }));
vi.mock('@client/app/hooks/data/paymentReviews', () => ({ usePaymentReviews: m.usePaymentReviews }));
vi.mock('@tanstack/react-router', () => ({
  useSearch: () => m.search,
  useNavigate: () => m.navigate,
  Link: ({
    to,
    params,
    search,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    children: React.ReactNode;
  }) => (
    <a href={to.replace('$userId', params?.userId ?? '') + (search ? `?${new URLSearchParams(search)}` : '')} {...rest}>
      {children}
    </a>
  ),
}));

import PaymentReviewsTab from './PaymentReviewsTab';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderTab = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <PaymentReviewsTab />
    </CssVarsProvider>
  );

const NOW = Date.parse('2026-10-10T12:00:00Z');
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const review = (over: Partial<PaymentReviewRow> = {}): PaymentReviewRow => ({
  id: 'r1',
  stripeReviewId: 'prv_1',
  chargeId: 'ch_1',
  paymentIntentId: 'pi_1',
  amount: 10000,
  currency: 'usd',
  riskLevel: 'elevated',
  riskScore: 68,
  openedReason: 'rule',
  subject: 'user',
  subjectId: 'u1',
  openedAt: hoursAgo(3),
  closedAt: null,
  closedReason: null,
  livemode: true,
  remindedAt: null,
  customerName: 'Jordan Ellis',
  customerEmail: 'jordan@example.com',
  ...over,
});
const show = (data: PaymentReviewRow[], over: Partial<PaymentReviewListResponse> = {}) =>
  m.usePaymentReviews.mockReturnValue({
    data: { data, truncated: false, openCount: data.length, livemode: true, ...over },
    dataUpdatedAt: NOW,
    isPending: false,
    error: null,
    refetch: m.refetch,
  });
const row = (id = 'r1') => within(screen.getByTestId(`payment-review-row-${id}`));

beforeEach(() => {
  vi.clearAllMocks();
  m.search = {};
  m.currentUser = { isAdmin: true };
  show([review()]);
});

describe('PaymentReviewsTab', () => {
  it('opens on the open reviews', () => {
    renderTab();
    expect(m.usePaymentReviews).toHaveBeenCalledWith({ state: 'open' });
    expect(row().getByText('Jordan Ellis')).toBeInTheDocument();
    expect(row().getByText('jordan@example.com')).toBeInTheDocument();
    expect(row().getByText('$100.00')).toBeInTheDocument();
    expect(row().getByText('Radar rule')).toBeInTheDocument();
    expect(screen.getByTestId('payment-review-risk-r1')).toHaveTextContent('Elevated68');
    expect(screen.getByTestId('payment-review-state-r1')).toHaveTextContent('Open');
  });

  it('links each payment to Stripe in a new tab, in the mode it was made in', () => {
    show([review(), review({ id: 'r2', livemode: false, paymentIntentId: null })]);
    renderTab();
    const live = screen.getByTestId('payment-review-open-stripe-btn-r1');
    expect(live).toHaveAttribute('href', 'https://dashboard.stripe.com/payments/pi_1');
    expect(live).toHaveAttribute('target', '_blank');
    expect(live).toHaveAccessibleName('Open in Stripe: Jordan Ellis, $100.00 (opens in a new tab)');
    expect(screen.getByTestId('payment-review-open-stripe-btn-r2')).toHaveAttribute(
      'href',
      'https://dashboard.stripe.com/test/payments/ch_1'
    );
    expect(screen.getByTestId('payment-review-open-queue-btn')).toHaveAttribute(
      'href',
      'https://dashboard.stripe.com/radar/reviews'
    );
  });

  it('marks a review that has waited over a day', () => {
    show([review({ openedAt: hoursAgo(24) }), review({ id: 'r2', openedAt: hoursAgo(25) })]);
    renderTab();
    expect(screen.getByTestId('payment-review-state-r1')).toHaveTextContent('Open');
    expect(screen.getByTestId('payment-review-state-r2')).toHaveTextContent('Over 1 day');
  });

  it.each([
    ['approved', 'Approved'],
    ['refunded', 'Refunded'],
    ['refunded_as_fraud', 'Refunded as fraud'],
    ['disputed', 'Disputed'],
    ['redacted', 'Closed'],
    [null, 'Closed'],
  ])('labels a review closed as %s', (closedReason, label) => {
    show([review({ closedAt: hoursAgo(1), closedReason })]);
    renderTab();
    expect(screen.getByTestId('payment-review-state-r1')).toHaveTextContent(new RegExp(`^${label}$`));
    expect(screen.getByTestId('payment-review-open-stripe-btn-r1')).toBeInTheDocument();
  });

  it('shows a payment with no matching customer, and one sent by a teammate without a risk level', () => {
    show([
      review({
        subject: 'unmatched',
        subjectId: null,
        customerName: null,
        customerEmail: null,
        openedReason: 'manual',
        riskLevel: null,
        riskScore: null,
      }),
    ]);
    renderTab();
    expect(screen.getByTestId('payment-review-customer-r1')).toHaveTextContent('No match');
    expect(screen.getByTestId('payment-review-customer-r1')).not.toHaveAttribute('href');
    expect(row().getByText('No customer found')).toBeInTheDocument();
    expect(row().getByText('Sent by a teammate')).toBeInTheDocument();
    expect(screen.getByTestId('payment-review-risk-r1')).toHaveTextContent('Not reported');
  });

  it('links users and organizations to their admin pages', () => {
    show([
      review(),
      review({ id: 'r2', subject: 'organization', subjectId: 'o1', customerName: 'Acme', customerEmail: null }),
    ]);
    renderTab();
    expect(screen.getByTestId('payment-review-customer-r1')).toHaveAttribute('href', '/admin/users/u1');
    expect(screen.getByTestId('payment-review-customer-r2')).toHaveAttribute(
      'href',
      '/admin?tab=organizations&orgId=o1'
    );
    expect(row('r2').getByText('Organization')).toBeInTheDocument();
  });

  it('names an organization without a link for an admin who cannot open Organizations', () => {
    m.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
    show([review({ subject: 'organization', subjectId: 'o1', customerName: 'Acme', customerEmail: null })]);
    renderTab();
    expect(screen.getByTestId('payment-review-customer-r1')).toHaveTextContent('Acme');
    expect(screen.getByTestId('payment-review-customer-r1')).not.toHaveAttribute('href');
  });

  it('offers a refresh when nothing is open', () => {
    show([]);
    renderTab();
    expect(screen.getByText('No payments to review')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('payment-review-refresh-btn'));
    expect(m.refetch).toHaveBeenCalledTimes(1);
  });

  it('reads the filter from the URL and clears back to the open reviews', () => {
    m.search = { paymentReviewState: 'closed' };
    show([], { openCount: 4 });
    renderTab();
    expect(m.usePaymentReviews).toHaveBeenCalledWith({ state: 'closed' });
    expect(screen.getByText('No reviews match this filter')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('payment-review-clear-filters-btn'));
    const [{ search }] = m.navigate.mock.calls[0];
    expect(search(m.search).paymentReviewState).toBeUndefined();
  });

  it('shows every state when the filter is removed', () => {
    m.search = { paymentReviewState: 'all' };
    renderTab();
    expect(m.usePaymentReviews).toHaveBeenCalledWith({ state: undefined });
  });

  it('offers a retry when the list fails to load', () => {
    m.usePaymentReviews.mockReturnValue({
      data: undefined,
      dataUpdatedAt: 0,
      isPending: false,
      error: new Error('down'),
      refetch: m.refetch,
    });
    renderTab();
    expect(screen.getByText("Couldn't load payment reviews.")).toBeInTheDocument();
    expect(screen.getByTestId('payment-review-open-queue-btn')).toBeInTheDocument();
  });
});
