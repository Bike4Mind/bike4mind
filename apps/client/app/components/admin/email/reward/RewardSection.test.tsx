import { createRef, type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { AxiosError, AxiosHeaders } from 'axios';
import { getThemeConfig } from '@client/app/utils/themes';
import type { CampaignBonus, CampaignBonuses } from '@client/app/hooks/data/gearPromotions';

const user = vi.hoisted(() => ({
  current: { isAdmin: true, adminPermissions: [] } as { isAdmin: boolean; adminPermissions?: string[] },
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: user.current }) }));
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api }));
const zone = vi.hoisted(() => ({ browser: 'America/Chicago' }));
vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  browserTimeZone: () => zone.browser,
}));

const settings = vi.hoisted(() => ({
  rows: undefined as { settingName: string; settingValue: unknown }[] | undefined,
}));
vi.mock('@client/app/hooks/data/settings', () => ({ useSettingsFromServer: () => ({ data: settings.rows }) }));

import { UndoToastProvider } from '../../shared';
import { RewardSection, type RewardSectionHandle } from './RewardSection';
import { SAVE_FIRST_REASON, SEND_PERMISSION_REASON, ZONE_LOCKED_HELPER } from './BonusCard';

const VOICE = 'b4m.voice.call_completed';
const appTheme = extendTheme({ ...getThemeConfig() });

const bonus = (overrides: Partial<CampaignBonus> & Pick<CampaignBonus, 'id'>): CampaignBonus => ({
  key: `voice-${overrides.id}`,
  campaignRef: { channel: 'email', id: 'job1' },
  trigger: { kind: 'action', action: VOICE, params: { minConnectedSeconds: 30 } },
  reward: { kind: 'credits', amount: 250 },
  firstN: null,
  startsAt: '2026-12-18T09:00:00.000Z',
  endsAt: '2026-12-25T23:59:00.000Z',
  claimGraceDays: 7,
  timeZone: 'America/Chicago',
  claimBy: '2027-01-01T23:59:00.000Z',
  status: 'draft',
  title: null,
  blurb: 'Finish a voice call of 30 seconds or more by Dec 25.',
  createdBy: 'admin1',
  activatedBy: null,
  createdAt: '2026-12-17T09:00:00.000Z',
  stats: {
    recipients: 2400,
    recipientsStaff: 0,
    clicks: 0,
    claims: 0,
    claimsStaff: 0,
    queued: 0,
    paidCredits: 0,
    paidCreditsStaff: 0,
    maxSpend: 600_000,
    fullyClaimed: false,
  },
  ...overrides,
});

const activeBonus = bonus({
  id: 'b1',
  status: 'active',
  stats: {
    recipients: 2400,
    recipientsStaff: 0,
    clicks: 1902,
    claims: 214,
    claimsStaff: 0,
    queued: 6,
    paidCredits: 53_500,
    paidCreditsStaff: 0,
    maxSpend: 600_000,
    fullyClaimed: false,
  },
});
const draftBonus = bonus({
  id: 'b2',
  reward: { kind: 'credits', amount: 100 },
  firstN: 500,
  stats: { ...activeBonus.stats, clicks: 0, claims: 0, queued: 0, paidCredits: 0, maxSpend: 50_000 },
});

const listing = (bonuses: CampaignBonus[], perPersonMaxCredits: number | null = null): CampaignBonuses => ({
  campaignRef: { channel: 'email', id: 'job1' },
  campaignName: 'December newsletter',
  bonuses,
  summary: {
    bonuses: bonuses.length,
    active: bonuses.filter(entry => entry.status === 'active').length,
    drafts: bonuses.filter(entry => entry.status === 'draft').length,
    recipients: bonuses.length ? 2400 : 0,
    totalMaxCredits: bonuses.reduce((sum, entry) => sum + entry.stats.maxSpend, 0),
    activeMaxCredits: 0,
    perPersonMaxCredits,
  },
  actions: [{ action: VOICE, gearKey: 'voice' }],
});

const apiError = (status: number, data: Record<string, unknown>) =>
  new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: 'Error',
    data,
    headers: {},
    config: { headers: new AxiosHeaders() },
  });

const renderSection = (
  data: CampaignBonuses | Error,
  props: {
    recipientEstimate?: number;
    scrollIntoView?: boolean;
    onRaisedMaxSpendChange?: (maxSpend: number | null) => void;
  } = {}
) => {
  if (data instanceof Error) api.get.mockRejectedValue(data);
  else api.get.mockResolvedValue({ data });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ref = createRef<RewardSectionHandle>();
  const onDirtyChange = vi.fn();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <UndoToastProvider>{children}</UndoToastProvider>
      </CssVarsProvider>
    </QueryClientProvider>
  );
  render(
    <RewardSection
      ref={ref}
      campaignId="job1"
      campaignName="December newsletter"
      onDirtyChange={onDirtyChange}
      {...props}
    />,
    { wrapper: Wrapper }
  );
  return { ref, onDirtyChange, queryClient };
};

const openBonus = async (id: string) => {
  fireEvent.click(await screen.findByTestId(`email-job-reward-bonus-${id}-header`));
  return screen.getByTestId(`email-job-reward-bonus-${id}-header`).parentElement as HTMLElement;
};

const typeInto = (testId: string, value: string, scope: HTMLElement = document.body) =>
  fireEvent.change(within(scope).getByTestId(testId), { target: { value } });

beforeEach(() => {
  vi.clearAllMocks();
  // A bonus past its Ends reads as ended; pin the clock inside the fixtures' window.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));
  user.current = { isAdmin: true, adminPermissions: [] };
  settings.rows = [];
  api.post.mockResolvedValue({ data: { id: 'b9', key: 'voice-b9', status: 'active', maxSpend: 0 } });
  api.patch.mockResolvedValue({ data: {} });
  api.put.mockResolvedValue({ data: {} });
  api.delete.mockResolvedValue({ data: undefined });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RewardSection', () => {
  it('shows the empty state and appends an expanded draft on + Add bonus', async () => {
    const { onDirtyChange } = renderSection(listing([]));
    expect(await screen.findByTestId('email-job-reward-empty')).toHaveTextContent(
      'No bonuses on this campaign. Add one to pay recipients who finish an action after reading it.'
    );

    fireEvent.click(screen.getByTestId('email-job-reward-add-bonus'));

    expect(screen.queryByTestId('email-job-reward-empty')).not.toBeInTheDocument();
    expect(screen.getByTestId('email-job-reward-bonus-new-header')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('email-job-reward-amount-input')).toBeInTheDocument();
    expect(screen.getByTestId('email-job-reward-draft-chip')).toHaveTextContent('1 draft');
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
  });

  it('scrolls itself into view once its bonuses load when the page was opened at Reward', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    renderSection(listing([activeBonus]), { scrollIntoView: true });

    await screen.findByTestId('email-job-reward-bonus-b1-header');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByTestId('email-job-reward-section'));
  });

  it('does not scroll when the page was opened normally', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    renderSection(listing([activeBonus]));

    await screen.findByTestId('email-job-reward-bonus-b1-header');
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('lists the bonuses with the summed max spend and its per-bonus breakdown', async () => {
    renderSection(listing([activeBonus, draftBonus], 300));

    expect(await screen.findByTestId('email-job-reward-total-value')).toHaveTextContent('650,000 credits');
    expect(screen.getByTestId('email-job-reward-total')).toHaveTextContent('2 bonuses \u00b7 2,400 recipients');
    expect(screen.getByTestId('email-job-reward-total-breakdown')).toHaveTextContent(
      'Voice call 600,000 + Voice call 50,000'
    );
    expect(screen.getAllByTestId('email-job-reward-bonus')).toHaveLength(2);
    expect(screen.getByTestId('email-job-reward-active-chip')).toHaveTextContent('1 active');
    expect(screen.getByTestId('email-job-reward-draft-chip')).toHaveTextContent('1 draft');
    expect(screen.getByTestId('email-job-reward-ceiling-input')).toHaveValue(300);
    expect(screen.getByTestId('email-job-reward-bonus-b2-header')).toHaveTextContent(
      'Voice call \u00b7 100 credits \u00b7 first 500 people \u00b7 max 50,000'
    );
  });

  it('recomputes a bonus and the total live as its inputs change, with no audience limit', async () => {
    renderSection(listing([activeBonus, draftBonus]));
    const card = await openBonus('b2');

    typeInto('email-job-reward-amount-input', '200', card);
    expect(within(card).getByTestId('email-job-reward-bonus-max-spend')).toHaveTextContent(
      '100,000 credits = first 500 people x 200'
    );
    expect(screen.getByTestId('email-job-reward-total-value')).toHaveTextContent('700,000 credits');

    typeInto('email-job-reward-first-n-input', '', card);
    typeInto('email-job-reward-amount-input', '10', card);
    expect(within(card).getByTestId('email-job-reward-bonus-max-spend')).toHaveTextContent(
      '24,000 credits = 2,400 recipients x 10'
    );
  });

  it('shows a 100,000-person campaign its full max spend', async () => {
    renderSection(listing([]), { recipientEstimate: 100_000 });
    fireEvent.click(await screen.findByTestId('email-job-reward-add-bonus'));
    typeInto('email-job-reward-amount-input', '10');
    expect(screen.getByTestId('email-job-reward-total-value')).toHaveTextContent('1,000,000 credits');
  });

  it('locks the action, amount, call length and Starts while a bonus runs, and shows its stats', async () => {
    renderSection(listing([activeBonus]));
    const card = await openBonus('b1');

    expect(within(card).getByRole('combobox', { name: 'Action' })).toBeDisabled();
    expect(within(card).getByTestId('email-job-reward-amount-input')).toBeDisabled();
    expect(within(card).getByTestId('email-job-reward-min-seconds-input')).toBeDisabled();
    expect(within(card).getByTestId('email-job-reward-starts-input')).toBeDisabled();
    expect(within(card).getByRole('combobox', { name: 'Time zone' })).toBeDisabled();
    expect(within(card).getByText(ZONE_LOCKED_HELPER)).toBeInTheDocument();
    expect(within(card).getAllByText('Locked while the bonus is active.').length).toBeGreaterThanOrEqual(3);
    expect(within(card).getByTestId('email-job-reward-first-n-input')).toBeEnabled();
    expect(within(card).getByTestId('email-job-reward-ends-input')).toBeEnabled();
    expect(within(card).getByTestId('email-job-reward-blurb-input')).toBeEnabled();
    expect(within(card).getByText('Can be extended while active.')).toBeInTheDocument();

    expect(within(card).getByTestId('email-job-reward-stat-clicks')).toHaveTextContent('1,902');
    expect(within(card).getByTestId('email-job-reward-stat-paid')).toHaveTextContent('53,500 / 600,000');
    expect(within(card).getByTestId('email-job-reward-link')).toHaveTextContent(
      `${window.location.origin}/gears?gear=voice-b1`
    );
  });

  it('enters Starts and Ends in the bonus zone, Central by default, with the admin time beside them', async () => {
    zone.browser = 'Asia/Manila';
    try {
      renderSection(listing([bonus({ id: 'b2' })]));
      const card = await openBonus('b2');
      expect(within(card).getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('(America/Chicago)');
      expect(within(card).getByRole('combobox', { name: 'Time zone' })).toBeEnabled();
      expect(within(card).getByTestId('email-job-reward-starts-input')).toHaveValue('2026-12-18T03:00');
      expect(within(card).getByTestId('email-job-reward-ends-local')).toHaveTextContent('your time (GMT+8)');
      expect(within(card).getByTestId('email-job-reward-starts-local')).toHaveTextContent('your time (GMT+8)');
      expect(within(card).getByTestId('email-job-reward-claim-by')).toHaveTextContent(/PM CT\.$/);
    } finally {
      zone.browser = 'America/Chicago';
    }
  });

  it('hides the your-time lines when the admin is in the bonus zone', async () => {
    renderSection(listing([bonus({ id: 'b2' })]));
    const card = await openBonus('b2');
    expect(within(card).queryByTestId('email-job-reward-ends-local')).not.toBeInTheDocument();
    expect(within(card).queryByTestId('email-job-reward-starts-local')).not.toBeInTheDocument();
  });

  it('names the paused state in its locks and offers Resume, and leaves an ended bonus read-only', async () => {
    const ended = bonus({ id: 'b3', status: 'ended', stats: { ...activeBonus.stats, fullyClaimed: true } });
    renderSection(listing([{ ...activeBonus, status: 'paused' }, ended]));
    const paused = await openBonus('b1');
    expect(within(paused).getAllByText('Locked while the bonus is paused.').length).toBeGreaterThanOrEqual(3);
    expect(within(paused).getByText('Can be extended while paused.')).toBeInTheDocument();
    expect(within(paused).getByTestId('email-job-reward-resume-btn')).toBeEnabled();

    const done = await openBonus('b3');
    expect(within(done).getByTestId('email-job-reward-bonus-b3-ended-note')).toBeInTheDocument();
    expect(within(done).getByTestId('email-job-reward-ends-input')).toBeDisabled();
    expect(within(done).queryByTestId('email-job-reward-end-btn')).not.toBeInTheDocument();
    expect(within(done).getByTestId('email-job-reward-stat-claims')).toHaveTextContent('214');
  });

  it.each(['active', 'paused'] as const)('makes an %s bonus read-only once its claim-by has passed', async status => {
    renderSection(
      listing([{ ...activeBonus, status, endsAt: '2026-12-12T12:00:00.000Z', claimBy: '2026-12-19T12:00:00.000Z' }])
    );
    const card = await openBonus('b1');

    expect(within(card).getByTestId('email-job-reward-bonus-b1-status')).toHaveTextContent('Ended');
    expect(within(card).getByTestId('email-job-reward-bonus-b1-ended-note')).toBeInTheDocument();
    for (const field of ['first-n', 'ends', 'claim-grace', 'blurb'])
      expect(within(card).getByTestId(`email-job-reward-${field}-input`)).toBeDisabled();
    for (const action of ['pause', 'resume', 'end'])
      expect(within(card).queryByTestId(`email-job-reward-${action}-btn`)).not.toBeInTheDocument();
    expect(within(card).getByTestId('email-job-reward-stat-claims')).toHaveTextContent('214');
    expect(screen.queryByTestId(`email-job-reward-${status}-chip`)).not.toBeInTheDocument();
  });

  it('keeps a bonus in its claim period editable, since the server still extends it', async () => {
    renderSection(listing([{ ...activeBonus, endsAt: '2026-12-19T12:00:00.000Z' }]));
    const card = await openBonus('b1');
    expect(within(card).getByTestId('email-job-reward-bonus-b1-status')).toHaveTextContent('Claims open');
    expect(within(card).getByTestId('email-job-reward-ends-input')).toBeEnabled();
    expect(within(card).getByTestId('email-job-reward-end-btn')).toBeEnabled();
  });

  it('drops an unsaved edit when the claim-by passes while the page is open', async () => {
    const { ref, onDirtyChange } = renderSection(listing([activeBonus, draftBonus]));
    const card = await openBonus('b1');
    typeInto('email-job-reward-first-n-input', '3000', card);
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

    vi.setSystemTime(new Date('2027-01-02T00:00:00.000Z'));
    await openBonus('b2');
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    await act(async () => expect(await ref.current?.save()).toBe(true));
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('shows the platform limit under the amount of a draft, before any save', async () => {
    settings.rows = [{ settingName: 'gearPromotionMaxCredits', settingValue: 2_500 }];
    renderSection(listing([activeBonus, draftBonus]));
    expect(within(await openBonus('b2')).getByTestId('email-job-reward-amount-helper')).toHaveTextContent(
      'Up to 2,500 credits.'
    );
    expect(within(await openBonus('b1')).getByTestId('email-job-reward-amount-helper')).toHaveTextContent(
      'Locked while the bonus is active.'
    );
  });

  it('shows the default limit when none is stored, and none while the settings load', async () => {
    renderSection(listing([draftBonus]));
    expect(within(await openBonus('b2')).getByTestId('email-job-reward-amount-helper')).toHaveTextContent(
      'Up to 10,000 credits.'
    );
    cleanup();
    settings.rows = undefined;
    renderSection(listing([draftBonus]));
    expect(within(await openBonus('b2')).queryByTestId('email-job-reward-amount-helper')).not.toBeInTheDocument();
  });

  it('shows no limit to an admin the server hides the setting from, instead of its default', async () => {
    user.current = { isAdmin: false, adminPermissions: ['email:manage', 'email:send'] };
    renderSection(listing([draftBonus]));
    expect(within(await openBonus('b2')).queryByTestId('email-job-reward-amount-helper')).not.toBeInTheDocument();
  });

  it('shows the platform spend limit on the max spend row of a draft, not only at activation', async () => {
    settings.rows = [{ settingName: 'gearPromotionMaxPool', settingValue: 1_000 }];
    const overDraft = { ...draftBonus, reward: { kind: 'credits' as const, amount: 2_000 } };
    renderSection(listing([{ ...overDraft, stats: { ...draftBonus.stats, maxSpend: 4_800_000 } }]));
    const card = await openBonus('b2');
    expect(within(card).getByTestId('email-job-reward-bonus-b2-max-spend-error')).toHaveTextContent(
      'This bonus could spend 4,800,000; the platform limit is 1,000.'
    );
  });

  it('checks a running bonus against the spend limit only when an edit raises its max spend', async () => {
    settings.rows = [{ settingName: 'gearPromotionMaxPool', settingValue: 1_000 }];
    const early = { ...activeBonus, firstN: 500, stats: { ...activeBonus.stats, maxSpend: 125_000 } };
    renderSection(listing([early]));
    const card = await openBonus('b1');
    expect(within(card).queryByTestId('email-job-reward-bonus-b1-max-spend-error')).not.toBeInTheDocument();
    typeInto('email-job-reward-first-n-input', '600', card);
    expect(within(card).getByTestId('email-job-reward-bonus-b1-max-spend-error')).toHaveTextContent(
      'the platform limit is 1,000.'
    );
  });

  it('shows no spend limit for a running bonus when the edit leaves first N alone', async () => {
    settings.rows = [{ settingName: 'gearPromotionMaxPool', settingValue: 1_000 }];
    // The stored max spend can sit below recipients x amount after the send's recount.
    renderSection(listing([{ ...activeBonus, stats: { ...activeBonus.stats, maxSpend: 60_000 } }]));
    const card = await openBonus('b1');
    typeInto('email-job-reward-blurb-input', 'New card text', card);
    expect(within(card).queryByTestId('email-job-reward-bonus-b1-max-spend-error')).not.toBeInTheDocument();
  });

  it.each([
    ['it is off', { isAdmin: true, adminPermissions: [] }, 0],
    ['the admin cannot read it', { isAdmin: false, adminPermissions: ['email:manage', 'email:send'] }, 1_000],
  ])('shows no spend limit when %s', async (_reason, currentUser, settingValue) => {
    user.current = currentUser;
    settings.rows = [{ settingName: 'gearPromotionMaxPool', settingValue }];
    renderSection(listing([draftBonus]));
    const card = await openBonus('b2');
    expect(within(card).queryByTestId('email-job-reward-bonus-b2-max-spend-error')).not.toBeInTheDocument();
  });

  it('says a campaign has no recipients yet instead of counting to zero', async () => {
    const empty = {
      ...draftBonus,
      reward: { kind: 'credits' as const, amount: 2_000 },
      firstN: 500,
      stats: { ...draftBonus.stats, recipients: 0, maxSpend: 2_000 },
    };
    const data = listing([empty]);
    renderSection({ ...data, summary: { ...data.summary, recipients: 0 } });
    const card = await openBonus('b2');
    expect(within(card).getByTestId('email-job-reward-bonus-max-spend')).toHaveTextContent(
      '2,000 credits = 1 person x 2,000, no recipients counted yet'
    );
    expect(screen.getByTestId('email-job-reward-total')).toHaveTextContent('1 bonus \u00b7 no recipients yet');

    fireEvent.click(within(card).getByTestId('email-job-reward-activate-btn'));
    const dialog = await screen.findByTestId('email-job-reward-activate-dialog');
    expect(dialog).toHaveTextContent('enough for one person, because no recipients are counted yet');
    expect(within(dialog).getByTestId('email-job-reward-activate-preview')).toHaveTextContent(
      '2,000 credits (1 person x 2,000, no recipients counted yet)'
    );
    expect(dialog).not.toHaveTextContent('0 recipients');
  });

  it('disables Activate, Pause and End with the reason when the admin lacks email:send', async () => {
    user.current = { isAdmin: false, adminPermissions: ['email:manage'] };
    renderSection(listing([activeBonus, draftBonus]));

    const activate = await screen.findByTestId('email-job-reward-activate-btn');
    expect(activate).toBeDisabled();
    expect(activate.closest('[data-testid="email-job-reward-blocked-action"]')).toHaveAttribute(
      'aria-label',
      SEND_PERMISSION_REASON
    );
    const card = await openBonus('b1');
    expect(within(card).getByTestId('email-job-reward-pause-btn')).toBeDisabled();
    expect(within(card).getByTestId('email-job-reward-end-btn')).toBeDisabled();
    expect(screen.getByTestId('email-job-reward-add-bonus')).toBeEnabled();
  });

  it('is read-only without email:manage', async () => {
    user.current = { isAdmin: false, adminPermissions: ['email:read'] };
    renderSection(listing([draftBonus]));
    const card = await openBonus('b2');

    expect(screen.queryByTestId('email-job-reward-add-bonus')).not.toBeInTheDocument();
    expect(screen.queryByTestId('email-job-reward-activate-btn')).not.toBeInTheDocument();
    expect(within(card).queryByTestId('email-job-reward-remove-btn')).not.toBeInTheDocument();
    expect(within(card).getByTestId('email-job-reward-amount-input')).toBeDisabled();
    expect(screen.getByTestId('email-job-reward-ceiling-input')).toBeDisabled();
  });

  it('keeps Activate off until an edited draft is saved', async () => {
    renderSection(listing([draftBonus]));
    const card = await openBonus('b2');
    typeInto('email-job-reward-amount-input', '120', card);

    const activate = within(card).getByTestId('email-job-reward-activate-btn');
    expect(activate).toBeDisabled();
    expect(activate.closest('[data-testid="email-job-reward-blocked-action"]')).toHaveAttribute(
      'aria-label',
      SAVE_FIRST_REASON
    );
  });

  it('activates only after the max spend is typed', async () => {
    renderSection(listing([activeBonus, draftBonus]));
    fireEvent.click(await screen.findByTestId('email-job-reward-activate-btn'));

    const dialog = await screen.findByTestId('email-job-reward-activate-dialog');
    expect(dialog).toHaveTextContent('Recipients of "December newsletter" (2,400 people)');
    expect(dialog).toHaveTextContent('50,000 credits (first 500 people x 100)');
    expect(dialog).toHaveTextContent('650,000 credits across 2 bonuses');
    expect(within(dialog).getByTestId('email-job-reward-activate-dialog-typed-input')).toHaveFocus();
    const confirm = within(dialog).getByTestId('email-job-reward-activate-dialog-confirm-btn');
    expect(confirm).toBeDisabled();

    typeInto('email-job-reward-activate-dialog-typed-input', '50000', dialog);
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/api/admin/gear-promotions/b2/activate', { confirmMaxSpend: 50_000 })
    );
    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent('Bonus activated.');
    expect(screen.queryByTestId('email-job-reward-activate-dialog')).not.toBeInTheDocument();
  });

  it('says how many recipients are staff before activating', async () => {
    renderSection(listing([{ ...draftBonus, stats: { ...draftBonus.stats, recipientsStaff: 9 } }]));
    fireEvent.click(await screen.findByTestId('email-job-reward-activate-btn'));
    expect(await screen.findByTestId('email-job-reward-activate-dialog')).toHaveTextContent(
      'Recipients of "December newsletter" (2,400 people, includes 9 staff)'
    );
  });

  it('shows the staff share under Recipients and Claims only when there is one', async () => {
    renderSection(
      listing([{ ...activeBonus, stats: { ...activeBonus.stats, recipientsStaff: 1200, claimsStaff: 3 } }])
    );
    const card = await openBonus('b1');
    expect(within(card).getByTestId('email-job-reward-stat-recipients')).toHaveTextContent(/^2,400$/);
    expect(within(card).getByTestId('email-job-reward-stat-recipients-staff')).toHaveTextContent(/^1,200 staff$/);
    expect(within(card).getByTestId('email-job-reward-stat-claims-staff')).toHaveTextContent(/^3 staff$/);
  });

  it('shows no staff line when no staff are counted', async () => {
    renderSection(listing([activeBonus]));
    const card = await openBonus('b1');
    expect(within(card).getByTestId('email-job-reward-stat-recipients')).toHaveTextContent('2,400');
    expect(within(card).queryByTestId('email-job-reward-stat-recipients-staff')).not.toBeInTheDocument();
    expect(within(card).queryByTestId('email-job-reward-stat-claims-staff')).not.toBeInTheDocument();
  });

  it('asks for the re-counted max spend when the audience moved since the draft was saved', async () => {
    api.post.mockRejectedValueOnce(
      apiError(400, {
        error: 'This bonus could spend 52000 credits. Type that number to activate it.',
        field: 'confirmMaxSpend',
        maxSpend: 52_000,
        recipients: 2600,
        recipientsStaff: 12,
      })
    );
    renderSection(listing([draftBonus]));
    fireEvent.click(await screen.findByTestId('email-job-reward-activate-btn'));
    const dialog = await screen.findByTestId('email-job-reward-activate-dialog');
    typeInto('email-job-reward-activate-dialog-typed-input', '50000', dialog);
    fireEvent.click(within(dialog).getByTestId('email-job-reward-activate-dialog-confirm-btn'));

    expect(await within(dialog).findByTestId('email-job-reward-dialog-error')).toHaveTextContent(
      'The audience changed since this bonus was saved. This bonus could spend 52000 credits.'
    );
    expect(dialog).toHaveTextContent('(2,600 people, includes 12 staff)');
    typeInto('email-job-reward-activate-dialog-typed-input', '52000', dialog);
    fireEvent.click(within(dialog).getByTestId('email-job-reward-activate-dialog-confirm-btn'));
    await waitFor(() =>
      expect(api.post).toHaveBeenLastCalledWith('/api/admin/gear-promotions/b2/activate', { confirmMaxSpend: 52_000 })
    );
  });

  it('ends a bonus through its confirm dialog', async () => {
    renderSection(listing([activeBonus]));
    const card = await openBonus('b1');
    fireEvent.click(within(card).getByTestId('email-job-reward-end-btn'));

    const dialog = await screen.findByTestId('email-job-reward-end-dialog');
    expect(dialog).toHaveTextContent('No one can claim it after this. Claims already paid stay paid.');
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId('email-job-reward-end-dialog-confirm-btn'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/admin/gear-promotions/b1/end', {}));
  });

  it('keeps the End dialog open with the server message when ending fails', async () => {
    api.post.mockRejectedValueOnce(apiError(409, { error: "An ended bonus can't be ended." }));
    renderSection(listing([activeBonus]));
    const card = await openBonus('b1');
    fireEvent.click(within(card).getByTestId('email-job-reward-end-btn'));
    const dialog = await screen.findByTestId('email-job-reward-end-dialog');
    fireEvent.click(within(dialog).getByTestId('email-job-reward-end-dialog-confirm-btn'));
    expect(await within(dialog).findByTestId('email-job-reward-dialog-error')).toHaveTextContent(
      "An ended bonus can't be ended."
    );
  });

  it('pauses at once with an Undo that resumes', async () => {
    renderSection(listing([activeBonus]));
    const card = await openBonus('b1');
    fireEvent.click(within(card).getByTestId('email-job-reward-pause-btn'));

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/admin/gear-promotions/b1/pause', {}));
    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent('Bonus paused.');
    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/admin/gear-promotions/b1/resume', {}));
  });

  it('removes a draft with an Undo that re-creates it under the same key', async () => {
    renderSection(listing([draftBonus]));
    const card = await openBonus('b2');
    fireEvent.click(within(card).getByTestId('email-job-reward-remove-btn'));

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/api/admin/gear-promotions/b2'));
    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent('Bonus removed.');
    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        '/api/admin/gear-promotions',
        expect.objectContaining({
          key: 'voice-b2',
          campaignRef: { channel: 'email', id: 'job1' },
          reward: { kind: 'credits', amount: 100 },
          firstN: 500,
        })
      )
    );
  });

  it('removes an unsaved draft with an Undo that puts it back in place as typed', async () => {
    renderSection(listing([]));
    fireEvent.click(await screen.findByTestId('email-job-reward-add-bonus'));
    typeInto('email-job-reward-amount-input', '100');
    fireEvent.click(screen.getByTestId('email-job-reward-add-bonus'));
    fireEvent.change(screen.getAllByTestId('email-job-reward-amount-input')[1], { target: { value: '200' } });

    fireEvent.click(screen.getAllByTestId('email-job-reward-remove-btn')[0]);
    expect(screen.getAllByTestId('email-job-reward-amount-input').map(input => input.getAttribute('value'))).toEqual([
      '200',
    ]);
    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent('Bonus removed.');

    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));
    await waitFor(() =>
      expect(screen.getAllByTestId('email-job-reward-amount-input').map(input => input.getAttribute('value'))).toEqual([
        '100',
        '200',
      ])
    );
    expect(api.delete).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('saves only the fields a running bonus can change', async () => {
    const { ref } = renderSection(listing([activeBonus]));
    const card = await openBonus('b1');
    typeInto('email-job-reward-first-n-input', '900', card);
    typeInto('email-job-reward-ends-input', '2026-12-31T23:59', card);

    let saved: boolean | undefined;
    await act(async () => {
      saved = await ref.current?.save();
    });

    expect(saved).toBe(true);
    expect(api.patch).toHaveBeenCalledWith('/api/admin/gear-promotions/b1', {
      firstN: 900,
      endsAt: '2027-01-01T05:59:00.000Z',
    });
  });

  it('reports the new max spend when an edit raises a running bonus, and none when it lowers it', async () => {
    const limited = { ...activeBonus, firstN: 500, stats: { ...activeBonus.stats, maxSpend: 125_000 } };
    const onRaisedMaxSpendChange = vi.fn();
    renderSection(listing([limited]), { onRaisedMaxSpendChange });
    const card = await openBonus('b1');

    typeInto('email-job-reward-first-n-input', '900', card);
    await waitFor(() => expect(onRaisedMaxSpendChange).toHaveBeenLastCalledWith(225_000));

    typeInto('email-job-reward-first-n-input', '400', card);
    await waitFor(() => expect(onRaisedMaxSpendChange).toHaveBeenLastCalledWith(null));
  });

  it('shows the claim-by time under the claim period and saves a changed one', async () => {
    const { ref } = renderSection(listing([activeBonus]));
    const card = await openBonus('b1');
    expect(within(card).getByTestId('email-job-reward-claim-by')).toHaveTextContent('claims are accepted until');
    typeInto('email-job-reward-claim-grace-input', '14', card);

    await act(async () => {
      await ref.current?.save();
    });
    expect(api.patch).toHaveBeenCalledWith('/api/admin/gear-promotions/b1', { claimGraceDays: 14 });
  });

  it("sends only this admin's changes when another admin edited the same bonus meanwhile", async () => {
    const { ref, queryClient } = renderSection(listing([activeBonus]));
    const card = await openBonus('b1');
    typeInto('email-job-reward-blurb-input', 'New text', card);

    // Another admin raised first N while this edit was open; the list refetches with it.
    api.get.mockResolvedValue({ data: listing([{ ...activeBonus, firstN: 900 }]) });
    await act(async () => {
      await queryClient.invalidateQueries();
    });

    await act(async () => {
      await ref.current?.save();
    });
    expect(api.patch).toHaveBeenCalledWith('/api/admin/gear-promotions/b1', { blurb: 'New text' });
  });

  it('shows a refused field under its input and reports the save as failed', async () => {
    api.patch.mockRejectedValueOnce(
      apiError(400, { error: "Can't be lower than the 300 people who already claimed it.", field: 'firstN' })
    );
    const { ref } = renderSection(listing([activeBonus]));
    const card = await openBonus('b1');
    typeInto('email-job-reward-first-n-input', '250', card);

    let saved: boolean | undefined;
    await act(async () => {
      saved = await ref.current?.save();
    });

    expect(saved).toBe(false);
    expect(within(card).getByText("Can't be lower than the 300 people who already claimed it.")).toBeInTheDocument();
  });

  it('explains a field that locked while it was being edited', async () => {
    api.patch.mockRejectedValueOnce(
      apiError(409, { error: 'Locked while the bonus is active: reward.', errorCode: 'gear_promotion_field_locked' })
    );
    const { ref } = renderSection(listing([draftBonus]));
    const card = await openBonus('b2');
    typeInto('email-job-reward-amount-input', '120', card);
    await act(async () => {
      await ref.current?.save();
    });
    expect(within(card).getByTestId('email-job-reward-bonus-b2-error')).toHaveTextContent(
      'The bonus started running while you edited it'
    );
  });

  it('creates a new bonus on save, and checks it first', async () => {
    const { ref } = renderSection(listing([]), { recipientEstimate: 2400 });
    fireEvent.click(await screen.findByTestId('email-job-reward-add-bonus'));

    await act(async () => {
      expect(await ref.current?.save()).toBe(false);
    });
    expect(screen.getByText('Enter a whole number of credits.')).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();

    typeInto('email-job-reward-amount-input', '250');
    typeInto('email-job-reward-first-n-input', '100');
    await act(async () => {
      expect(await ref.current?.save()).toBe(true);
    });
    expect(api.post).toHaveBeenCalledWith(
      '/api/admin/gear-promotions',
      expect.objectContaining({
        campaignRef: { channel: 'email', id: 'job1' },
        trigger: { kind: 'action', action: VOICE, params: {} },
        reward: { kind: 'credits', amount: 250 },
        firstN: 100,
      })
    );
  });

  it('saves and clears the per-person ceiling, and shows a refusal under it', async () => {
    const { ref } = renderSection(listing([activeBonus], 300));
    await screen.findByTestId('email-job-reward-total');

    typeInto('email-job-reward-ceiling-input', '');
    await act(async () => {
      await ref.current?.save();
    });
    expect(api.put).toHaveBeenCalledWith('/api/admin/gear-promotions/campaigns/email/job1', {
      perPersonMaxCredits: null,
    });

    api.put.mockRejectedValueOnce(
      apiError(400, { error: 'Must be at least the largest bonus (250 credits).', field: 'perPersonMaxCredits' })
    );
    typeInto('email-job-reward-ceiling-input', '100');
    await act(async () => {
      expect(await ref.current?.save()).toBe(false);
    });
    expect(api.put).toHaveBeenLastCalledWith('/api/admin/gear-promotions/campaigns/email/job1', {
      perPersonMaxCredits: 100,
    });
    expect(screen.getByText('Must be at least the largest bonus (250 credits).')).toBeInTheDocument();
  });

  it('offers a retry when the bonuses fail to load', async () => {
    renderSection(apiError(500, { error: 'Database unavailable' }));
    expect(await screen.findByTestId('admin-error-state')).toHaveTextContent(
      'Bonuses could not be loaded. Database unavailable'
    );
    api.get.mockResolvedValue({ data: listing([]) });
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(await screen.findByTestId('email-job-reward-empty')).toBeInTheDocument();
  });
});
