import React from 'react';
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { GearStatus } from '@client/app/hooks/useGearsStatus';
import { toast } from 'sonner';
import { AxiosError, type AxiosResponse } from 'axios';

const { state, logEvent } = vi.hoisted(() => ({
  state: {
    gears: [] as GearStatus[],
    mutate: vi.fn(),
    navigate: vi.fn(),
    isMobile: false,
  },
  logEvent: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => state.navigate,
  useRouter: () => ({ state: { location: { href: '/gears' } } }),
  useRouterState: ({ select }: { select: (s: { location: { pathname: string } }) => string }) =>
    select({ location: { pathname: '/gears' } }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: vi.fn().mockResolvedValue({}) } }));
vi.mock('@client/app/hooks/useGearsStatus', () => ({
  useClaimGear: () => ({ mutate: state.mutate, isPending: false }),
}));
vi.mock('@client/app/hooks/useVisibleGears', () => ({
  useVisibleGears: () => ({ gears: state.gears, isPending: false, refetch: vi.fn() }),
}));
vi.mock('@client/app/components/Files/Browser', () => ({ useFileBrowser: () => ({ setOpen: vi.fn() }) }));
vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => state.isMobile }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: logEvent }) }));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled: () => true }),
}));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({ useUserSettings: () => ({ settings: {} }) }));

import GearsPage from './index';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderPage = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <GearsPage />
    </CssVarsProvider>
  );

const gear = (key: string, kind: GearStatus['kind'], overrides: Partial<GearStatus> = {}): GearStatus =>
  ({
    key,
    kind,
    unlocked: false,
    credits: 250,
    title: `${key} title`,
    tagline: '',
    intro: `${key} intro`,
    cta: `Try ${key}`,
    ctaAction: `navigate:/${key}`,
    ...overrides,
  }) as GearStatus;

// One gear per reward state, spread over every tab.
const FIXTURE: GearStatus[] = [
  gear('models', 'skill', { unlocked: true, claimed: true }),
  gear('projects', 'destination', { unlocked: true, claimable: true, credits: 1000 }),
  gear('agents', 'destination', { credits: 1000 }),
  gear('published', 'destination', { unlocked: true, rewardPending: true, credits: 5000 }),
  gear('mementos', 'skill', { unlocked: true, claimable: true }),
  gear('websearch', 'skill'),
  gear('image', 'skill', { unlocked: true, claimable: true, credits: 100 }),
  gear('slack', 'skill'),
];

const openTab = (name: RegExp) => userEvent.click(screen.getByRole('tab', { name }));

beforeAll(() => {
  // jsdom has no layout; the page scrolls cards and the tab strip into view.
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  state.gears = FIXTURE;
  state.mutate.mockReset();
  state.navigate.mockReset();
  state.isMobile = false;
  logEvent.mockClear();
});

describe('GearsPage reward markers', () => {
  it('names the page in the tab title, replacing the previous page title', () => {
    document.title = 'New Notebook';
    renderPage();
    expect(document.title).toBe('Gears');
  });

  it('logs that the Gears page opened', () => {
    renderPage();
    expect(logEvent).toHaveBeenCalledWith({ type: 'gears_page_opened' });
  });

  it('draws each reward state with its own marker', () => {
    renderPage();
    // Claimed: the grey check, nothing to claim.
    expect(screen.getByTestId('gear-unlocked-models')).toBeInTheDocument();
    expect(screen.queryByTestId('gear-claim-models')).not.toBeInTheDocument();
    // Claimable: the amount chip plus the claim button.
    expect(screen.getByTestId('gear-reward-projects')).toHaveTextContent('1,000');
    expect(screen.getByTestId('gear-claim-projects')).toHaveTextContent('Claim 1,000 credits');
    // Locked: the amount, no button.
    expect(screen.getByTestId('gear-reward-agents')).toHaveTextContent('1,000');
    expect(screen.queryByTestId('gear-claim-agents')).not.toBeInTheDocument();
    // Pending: the yellow chip and the note saying what it waits for.
    expect(screen.getByTestId('gear-pending-published')).toBeInTheDocument();
    expect(screen.getByTestId('gear-pending-note-published')).toHaveTextContent(
      'Once someone else with a verified email opens your artifact link while signed in, you can claim 5,000 credits.'
    );
  });

  it('draws no marker for a reward set to zero, earned or not', () => {
    state.gears = [
      gear('models', 'skill', { unlocked: true, credits: 0 }),
      gear('projects', 'destination', { credits: 0 }),
    ];
    renderPage();
    for (const key of ['models', 'projects']) {
      for (const marker of ['gear-unlocked', 'gear-reward', 'gear-pending', 'gear-claim']) {
        expect(screen.queryByTestId(`${marker}-${key}`)).not.toBeInTheDocument();
      }
    }
  });

  it('claims the gear its button belongs to, without acting as a click on the card', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('gear-claim-projects'));
    expect(state.mutate).toHaveBeenCalledTimes(1);
    expect(state.mutate.mock.calls[0][0]).toBe('projects');
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it('tells the user a queued claim will pay later', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('gear-claim-projects'));
    vi.mocked(toast.success).mockClear();
    state.mutate.mock.calls[0][1].onSuccess({ key: 'projects', queued: true });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.success).mock.calls[0][0]).toMatch(/pays out as soon as the daily reward budget allows/);
  });

  it('does not invite a retry when the reward is refused for the account', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('gear-claim-projects'));
    vi.mocked(toast.error).mockClear();
    state.mutate.mock.calls[0][1].onError(
      new AxiosError('Forbidden', '403', undefined, undefined, {
        status: 403,
        data: { error: 'account_blocked' },
      } as AxiosResponse)
    );
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe("This reward isn't available for your account.");
  });

  it('does not read a 403 from another gate as a refused account', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('gear-claim-projects'));
    vi.mocked(toast.error).mockClear();
    state.mutate.mock.calls[0][1].onError(
      new AxiosError('Forbidden', '403', undefined, undefined, {
        status: 403,
        data: { error: 'Forbidden' },
      } as AxiosResponse)
    );
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe("Couldn't claim the reward. Try again.");
  });

  it('a click on the card itself acts on its CTA and claims nothing', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('gear-card-projects'));
    expect(state.navigate).toHaveBeenCalledWith(expect.objectContaining({ to: '/projects' }));
    expect(state.mutate).not.toHaveBeenCalled();
  });
});

describe('GearsPage tabs', () => {
  it('counts the claimable rewards on each tab, and shows no count where there are none', () => {
    renderPage();
    expect(screen.getByTestId('gears-tab-claimable-getting-started')).toHaveTextContent('1');
    expect(screen.getByTestId('gears-tab-claimable-features')).toHaveTextContent('1');
    expect(screen.getByTestId('gears-tab-claimable-generators')).toHaveTextContent('1');
    expect(screen.queryByTestId('gears-tab-claimable-integrations')).not.toBeInTheDocument();
  });

  it('shows every gear once across the four tabs', async () => {
    renderPage();
    const seen: string[] = [];
    for (const name of [/Getting Started/, /Explore Features/, /Generators/, /Integrations/]) {
      await openTab(name);
      const panel = screen.getByRole('tabpanel');
      seen.push(
        ...within(panel)
          .queryAllByTestId(/^gear-card-/)
          .map(el => el.dataset.testid!.replace('gear-card-', ''))
      );
    }
    expect(seen.sort()).toEqual(FIXTURE.map(g => g.key).sort());
  });
});

describe('GearsPage open card', () => {
  it('opens the long-form view from a card and returns to the list on Back', async () => {
    renderPage();
    await openTab(/Explore Features/);
    await userEvent.click(screen.getByTestId('gear-card-mementos'));
    expect(screen.getByTestId('gear-detail-mementos')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('gear-detail-back-btn'));
    expect(screen.queryByTestId('gear-detail-mementos')).not.toBeInTheDocument();
    expect(screen.getByTestId('gear-card-mementos')).toBeInTheDocument();
  });

  it('claims from the open card header on a desktop', async () => {
    renderPage();
    await openTab(/Explore Features/);
    await userEvent.click(screen.getByTestId('gear-card-mementos'));
    const header = screen.getByTestId('gear-detail-mementos');
    await userEvent.click(within(header).getByTestId('gear-claim-mementos'));
    expect(state.mutate.mock.calls[0][0]).toBe('mementos');
    expect(screen.queryByTestId('gear-detail-claim-mementos')).not.toBeInTheDocument();
  });

  it('claims from the strip under the header on a phone', async () => {
    state.isMobile = true;
    renderPage();
    await openTab(/Explore Features/);
    await userEvent.click(screen.getByTestId('gear-card-mementos'));
    await userEvent.click(screen.getByTestId('gear-detail-claim-mementos'));
    expect(state.mutate.mock.calls[0][0]).toBe('mementos');
  });
});

describe('GearsPage pending reward explanations', () => {
  const pendingCases = [
    { reason: 'unverified', message: 'Verify your email to claim 250 credits.' },
    { reason: 'too_new', message: 'Claimable for 250 credits once your account is 7 days old.' },
    {
      reason: 'reward_check',
      message:
        'Once someone else with a verified email opens your artifact link while signed in, you can claim 250 credits.',
    },
  ] as const;

  it.each(pendingCases)('explains $reason in the card grid', async ({ reason, message }) => {
    state.gears = [gear('mementos', 'skill', { unlocked: true, rewardPending: true, pendingReason: reason })];
    renderPage();
    await openTab(/Explore Features/);
    expect(screen.getByTestId('gear-pending-note-mementos')).toHaveTextContent(message);
    expect(screen.queryByTestId('gear-claim-mementos')).not.toBeInTheDocument();
  });

  it.each([
    [2, '2 days'],
    [1, '1 day'],
  ])('quotes the admin-set age %i the server sends with too_new', async (minAccountAgeDays, age) => {
    state.gears = [
      gear('mementos', 'skill', {
        unlocked: true,
        rewardPending: true,
        pendingReason: 'too_new',
        minAccountAgeDays,
      }),
    ];
    renderPage();
    await openTab(/Explore Features/);
    expect(screen.getByTestId('gear-pending-note-mementos')).toHaveTextContent(
      `Claimable for 250 credits once your account is ${age} old.`
    );
  });

  describe.each([false, true])('detail with mobile=%s', isMobile => {
    it.each(pendingCases)('keeps the $reason explanation when opened', async ({ reason, message }) => {
      state.isMobile = isMobile;
      state.gears = [gear('mementos', 'skill', { unlocked: true, rewardPending: true, pendingReason: reason })];
      renderPage();
      await openTab(/Explore Features/);
      await userEvent.click(screen.getByTestId('gear-card-mementos'));
      const detail = within(screen.getByTestId('gear-detail-mementos'));
      expect(detail.getByTestId('gear-pending-note-mementos')).toHaveTextContent(message);
      expect(detail.queryByTestId('gear-claim-mementos')).not.toBeInTheDocument();
      expect(detail.queryByTestId('gear-detail-claim-mementos')).not.toBeInTheDocument();
    });
  });
});
