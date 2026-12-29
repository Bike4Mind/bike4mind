import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

/**
 * The real BillingModal, PlansSection, CreditsSection and data hooks on a real QueryClient with the
 * app's defaults (providers.tsx), over a fake network that answers after NETWORK_MS. The other Billing
 * tests mock PlansSection and the hooks, so they cannot see how the sections' queries interact: a failed
 * query used to be refetched every time PlansSection mounted, which unmounted it again, in a loop.
 */

const NETWORK_MS = 30;
const WINDOW_MS = 3000;
const PLANS_URL = '/api/stripe/subscription-plans';
const OWN_URL = '/api/subscriptions/own';
const SEAT_URL = '/api/subscriptions/seat-plan';

const net = vi.hoisted(() => ({
  failing: new Set<string>(),
  calls: [] as string[],
  responses: new Map<string, unknown>(),
  credits: 5000,
}));

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    get: (url: string) => {
      net.calls.push(url);
      const path = url.split('?')[0];
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (net.failing.has(path)) reject(new Error(`500 ${path}`));
          else resolve({ data: net.responses.has(path) ? net.responses.get(path) : [] });
        }, NETWORK_MS);
      });
    },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
  }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: (key: string) => key === 'enforceCredits',
  useConfig: () => ({ data: { seedStageName: 'production' } }),
  useSettingsFromServer: () => ({ data: [] }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'user_1' } }) }));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({
  useSelectedAccount: () => ({ selectedAccount: null }),
}));
vi.mock('@client/app/hooks/useEffectiveCredits', () => ({ useEffectiveCredits: () => net.credits }));
vi.mock('@client/app/hooks/useSignupGrantCredits', () => ({ useSignupGrantCredits: () => 0 }));
vi.mock('@client/app/hooks/data/organizations', () => ({ useGetUserOrganizations: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: vi.fn() }) }));
vi.mock('@client/app/utils/funnelEvents', () => ({
  trackUpsell: vi.fn(),
  trackBeginCheckout: vi.fn(),
  checkoutSurfaceParam: (surface: string) => surface,
}));
vi.mock('@client/app/hooks/useSelectedModelAnswerCost', () => ({ useSelectedModelAnswerCost: () => null }));
vi.mock('@client/app/components/organizations/CreateTeamModal', () => ({
  useCreateTeamModal: (selector: (state: { open: () => void }) => unknown) => selector({ open: vi.fn() }),
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('./CreditsExplanation', () => ({ default: () => null }));
vi.mock('../Credits/PaymentButton', () => ({
  default: ({ packageId }: { packageId: string }) => (
    <button type="button" data-testid="credits-purchase-btn" data-package={packageId} />
  ),
}));

import { PROFESSIONAL_PRICE_ID } from '@bike4mind/server-utils/lib/userSubscriptions/constants';
import BillingModal from './BillingModal';

const appTheme = extendTheme({ ...getThemeConfig() });

// Same query defaults as the app's QueryClient in providers.tsx.
const makeClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false },
      mutations: { retry: false },
    },
  });

const Wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={makeClient()}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const renderModal = () =>
  render(
    <Wrapper>
      <BillingModal open onClose={() => {}} />
    </Wrapper>
  );

const count = (path: string) => net.calls.filter(url => url.split('?')[0] === path).length;
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const seatPlan = { organizationId: 'org_1', organizationName: 'Acme', planName: 'Team' };
const sectionOrder = () =>
  screen
    .getAllByTestId(/^billing-section-(plans|credits)$/)
    .map(el => el.getAttribute('data-testid'))
    .join(',');
const radios = () => screen.getAllByRole('radio') as HTMLInputElement[];
const checkedPack = () => radios().find(radio => radio.checked)?.value;
const pickLastPack = () => {
  const last = radios()[radios().length - 1];
  fireEvent.click(last);
  return last.value;
};

beforeEach(() => {
  vi.useFakeTimers();
  net.failing.clear();
  net.calls.length = 0;
  net.responses.clear();
  net.responses.set(PLANS_URL, [{ id: PROFESSIONAL_PRICE_ID, active: true, unit_amount: 1500 }]);
  net.responses.set(SEAT_URL, { seatPlan: null });
  net.credits = 5000;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('BillingModal with real queries - plan prices fail', () => {
  beforeEach(() => net.failing.add(PLANS_URL));

  it('sends one request on open and none while it stays open', async () => {
    renderModal();
    await advance(200);
    expect(count(PLANS_URL)).toBe(1);

    await advance(WINDOW_MS);
    expect(count(PLANS_URL)).toBe(1);
    // The second read is PlansSection's mount refetching stale data, the same as when everything loads.
    expect(count(OWN_URL)).toBeLessThanOrEqual(2);
  });

  it('shows the alert with Retry in the plans section and keeps the credit packs usable', async () => {
    renderModal();
    await advance(WINDOW_MS);

    const plansSection = screen.getByTestId('billing-section-plans');
    const alert = within(plansSection).getByTestId('billing-plans-error');
    expect(alert.textContent).toContain('We could not load the plans.');
    expect(within(alert).getByTestId('billing-plans-retry-btn').textContent).toBe('Retry');
    expect(screen.queryByTestId('subscription-modal-personal-tab')).toBeNull();
    expect(screen.queryByTestId('billing-plans-error-manage-row')).toBeNull();
    expect(sectionOrder()).toBe('billing-section-plans,billing-section-credits');

    const picked = pickLastPack();
    expect(checkedPack()).toBe(picked);
  });

  it('sends exactly one request per Retry click and keeps the alert and the picked pack while it runs', async () => {
    renderModal();
    await advance(WINDOW_MS);
    const picked = pickLastPack();
    expect(picked).not.toBe(radios()[0].value);

    fireEvent.click(screen.getByTestId('billing-plans-retry-btn'));
    await advance(5);
    expect(count(PLANS_URL)).toBe(2);
    expect(screen.getByTestId('billing-plans-error')).toBeTruthy();
    expect((screen.getByTestId('billing-plans-retry-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('plans-section-skeleton')).toBeNull();
    expect(checkedPack()).toBe(picked);

    await advance(WINDOW_MS);
    expect(count(PLANS_URL)).toBe(2);
    const retry = screen.getByTestId('billing-plans-retry-btn') as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    expect(document.activeElement).toBe(retry);
    expect(checkedPack()).toBe(picked);

    fireEvent.click(retry);
    await advance(WINDOW_MS);
    expect(count(PLANS_URL)).toBe(3);
  });

  it('replaces the alert with the plan cards when a Retry works, and focuses the plans heading', async () => {
    renderModal();
    await advance(WINDOW_MS);
    const picked = pickLastPack();

    net.failing.delete(PLANS_URL);
    fireEvent.click(screen.getByTestId('billing-plans-retry-btn'));
    await advance(WINDOW_MS);

    expect(count(PLANS_URL)).toBe(2);
    expect(screen.queryByTestId('billing-plans-error')).toBeNull();
    expect(screen.getByTestId('subscription-modal-personal-tab')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId('billing-section-plans-heading'));
    expect(checkedPack()).toBe(picked);
  });

  it('points the low-balance banner at the credit packs', async () => {
    net.credits = 0;
    renderModal();
    await advance(WINDOW_MS);

    const action = screen.getByTestId('billing-low-balance-action');
    expect(action.textContent).toBe('Top up');
    fireEvent.click(action);
    expect(document.activeElement).toBe(screen.getByTestId('billing-section-credits-heading'));
  });

  it('keeps a way to the Stripe portal for a subscriber', async () => {
    net.responses.set(OWN_URL, [
      { subscriptionId: 'sub_1', priceId: 'price_unknown', status: 'past_due', canceledAt: null, periodEndsAt: '2027-01-01' },
    ]);
    renderModal();
    await advance(WINDOW_MS);

    const row = screen.getByTestId('billing-plans-error-manage-row');
    expect(row.textContent).toContain('Subscription');
    const manage = within(row).getByTestId('plan-card-manage-subscription-btn');
    expect(manage.className).toContain('variantSolid');
    expect(screen.getByTestId('billing-plans-error')).toBeTruthy();
  });

  it('shows the seat notice and no alert for a seat-plan holder', async () => {
    net.responses.set(SEAT_URL, { seatPlan });
    renderModal();
    await advance(WINDOW_MS);

    expect(count(PLANS_URL)).toBe(1);
    expect(screen.getByTestId('billing-seat-plan-notice')).toBeTruthy();
    expect(screen.queryByTestId('billing-plans-error')).toBeNull();
  });
});

describe('BillingModal with real queries - own subscriptions fail', () => {
  beforeEach(() => net.failing.add(OWN_URL));

  it('sends one request and keeps the plan state on screen', async () => {
    renderModal();
    await advance(WINDOW_MS);

    expect(count(OWN_URL)).toBe(1);
    expect(count(PLANS_URL)).toBe(1);
    expect(screen.getByTestId('billing-current-plan-unavailable').textContent).toContain(
      'We could not load your plan.'
    );
    expect(screen.getByTestId('subscription-modal-personal-tab')).toBeTruthy();
  });

  it('sends one request for a user with a seat plan', async () => {
    net.responses.set(SEAT_URL, { seatPlan });
    renderModal();
    await advance(WINDOW_MS);

    expect(count(OWN_URL)).toBe(1);
    expect(screen.getByTestId('billing-current-plan-unavailable')).toBeTruthy();
  });

  it('keeps Unavailable and the sections in place while the header Retry runs', async () => {
    renderModal();
    await advance(WINDOW_MS);
    const order = sectionOrder();
    const picked = pickLastPack();

    fireEvent.click(screen.getByTestId('billing-current-plan-retry'));
    await advance(5);
    expect(count(OWN_URL)).toBe(2);
    expect(screen.getByTestId('billing-current-plan-unavailable')).toBeTruthy();
    expect((screen.getByTestId('billing-current-plan-retry') as HTMLButtonElement).disabled).toBe(true);
    expect(sectionOrder()).toBe(order);
    expect(screen.getByTestId('subscription-modal-personal-tab')).toBeTruthy();
    expect(checkedPack()).toBe(picked);

    await advance(WINDOW_MS);
    expect(count(OWN_URL)).toBe(2);
    expect(screen.getByTestId('billing-current-plan-unavailable')).toBeTruthy();
  });

  it('shows both states, each with its own Retry, when the plan prices fail too', async () => {
    net.failing.add(PLANS_URL);
    renderModal();
    await advance(WINDOW_MS);

    expect(count(OWN_URL)).toBe(1);
    expect(count(PLANS_URL)).toBe(1);
    expect(screen.getByTestId('billing-current-plan-retry')).toBeTruthy();
    expect(screen.getByTestId('billing-plans-retry-btn')).toBeTruthy();

    fireEvent.click(screen.getByTestId('billing-plans-retry-btn'));
    await advance(WINDOW_MS);
    expect(count(PLANS_URL)).toBe(2);
    expect(count(OWN_URL)).toBe(1);
  });
});

describe('BillingModal with real queries - everything loads', () => {
  it('renders the plan cards and the credit packs', async () => {
    renderModal();
    await advance(WINDOW_MS);

    expect(count(PLANS_URL)).toBe(1);
    expect(screen.queryByTestId('billing-plans-error')).toBeNull();
    expect(screen.getByTestId('subscription-modal-personal-tab')).toBeTruthy();
    expect(screen.getAllByTestId('credits-purchase-btn').length).toBeGreaterThan(0);
  });
});
