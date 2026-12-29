import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { PromotionListRow } from '@client/app/hooks/data/gearPromotions';

const user = vi.hoisted(() => ({
  current: { isAdmin: true, adminPermissions: [] } as { isAdmin: boolean; adminPermissions?: string[] },
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: user.current }) }));
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api }));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

import { UndoToastProvider } from './shared';
import { GearPromotionsList } from './GearPromotionsList';

const VOICE = 'b4m.voice.call_completed';
const LIST_URL = '/api/admin/gear-promotions/campaigns/email';
const appTheme = extendTheme({ ...getThemeConfig() });

const row = (overrides: Partial<PromotionListRow> & Pick<PromotionListRow, 'id' | 'key'>): PromotionListRow => ({
  title: null,
  action: VOICE,
  campaignRef: { channel: 'email', id: '6b254087d5b2aa070365855c' },
  campaignName: 'December newsletter',
  // Noon UTC, so the window reads the same in any test machine's zone.
  startsAt: '2026-12-18T12:00:00.000Z',
  endsAt: '2026-12-25T12:00:00.000Z',
  claimBy: '2027-01-01T12:00:00.000Z',
  status: 'active',
  firstN: null,
  claims: 214,
  paidCredits: 53_500,
  maxSpend: 600_000,
  fullyClaimed: false,
  ...overrides,
});

const ACTIVE = row({ id: 'p1', key: 'voice-dec18', title: 'Voice bonus' });
const DRAFT = row({
  id: 'p2',
  key: 'voice-early',
  status: 'draft',
  firstN: 500,
  claims: 0,
  paidCredits: 0,
  maxSpend: 50_000,
});
const FULL = row({
  id: 'p3',
  key: 'voice-full',
  firstN: 196,
  claims: 196,
  paidCredits: 49_000,
  maxSpend: 49_000,
  fullyClaimed: true,
});
const PAUSED = row({ id: 'p4', key: 'voice-paused', status: 'paused' });
const ORPHAN = row({ id: 'p5', key: 'voice-orphan', status: 'ended', campaignName: null });

const renderList = () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <UndoToastProvider>{children}</UndoToastProvider>
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return render(<GearPromotionsList />, { wrapper: Wrapper });
};

const listReturns = (rows: PromotionListRow[]) => api.get.mockResolvedValue({ data: { promotions: rows } });
const openMenu = async (key: string) =>
  fireEvent.click(await screen.findByTestId(`manage-gears-promotion-actions-${key}`));
/** Runs the search reducer the component handed to navigate, from an empty URL. */
const lastSearch = () => {
  const { search } = navigate.mock.calls.at(-1)?.[0] as { search: (previous: object) => Record<string, unknown> };
  return search({});
};

describe('GearPromotionsList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Status depends on the clock (a bonus past its Ends reads as ended); pin it inside the fixtures' window.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));
    user.current = { isAdmin: true, adminPermissions: [] };
    api.post.mockResolvedValue({ data: { status: 'paused' } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a running bonus past its claim-by as ended', async () => {
    listReturns([
      row({ id: 'p9', key: 'voice-over', endsAt: '2026-12-12T12:00:00.000Z', claimBy: '2026-12-19T12:00:00.000Z' }),
    ]);
    renderList();

    await screen.findByTestId('manage-gears-promotion-row-voice-over');
    expect(screen.getByTestId('manage-gears-promotion-status-voice-over')).toHaveTextContent('Ended');
  });

  it('shows a running bonus between Ends and claim-by as claims open', async () => {
    listReturns([row({ id: 'p9', key: 'voice-over', endsAt: '2026-12-19T12:00:00.000Z' })]);
    renderList();

    await screen.findByTestId('manage-gears-promotion-row-voice-over');
    expect(screen.getByTestId('manage-gears-promotion-status-voice-over')).toHaveTextContent('Claims open');
  });

  it('shows one row per bonus with its campaign, window, limit, spend and status', async () => {
    listReturns([ACTIVE, DRAFT, FULL, PAUSED]);
    renderList();

    const active = await screen.findByTestId('manage-gears-promotion-row-voice-dec18');
    expect(api.get).toHaveBeenCalledWith(LIST_URL);
    expect(screen.getByTestId('manage-gears-promotions-table')).toBeInTheDocument();
    expect(active).toHaveTextContent('Voice bonus');
    expect(active).toHaveTextContent('voice-dec18');
    expect(active).toHaveTextContent('Voice call');
    expect(active).toHaveTextContent('December newsletter');
    expect(active).toHaveTextContent('Dec 18 - Dec 25');
    expect(active).toHaveTextContent('Everyone');
    expect(active).toHaveTextContent('53,500 / 600,000');
    expect(screen.getByTestId('manage-gears-promotion-status-voice-dec18')).toHaveTextContent('Active');

    const draft = screen.getByTestId('manage-gears-promotion-row-voice-early');
    expect(draft).toHaveTextContent('Voice call bonus');
    expect(draft).toHaveTextContent('First 500');
    expect(draft).toHaveTextContent('0 / 50,000');
    expect(screen.getByTestId('manage-gears-promotion-status-voice-early')).toHaveTextContent('Draft');
    expect(screen.getByTestId('manage-gears-promotion-status-voice-full')).toHaveTextContent('Fully claimed');
    expect(screen.getByTestId('manage-gears-promotion-status-voice-paused')).toHaveTextContent('Paused');
  });

  it('fits its columns and the row menu in the 69rem a 1440 px screen leaves for the table', async () => {
    listReturns([ACTIVE]);
    renderList();

    const row = await screen.findByTestId('manage-gears-promotion-row-voice-dec18');
    const table = row.closest('table') as HTMLTableElement;
    const columns = [...table.querySelectorAll<HTMLElement>('thead th')].map(cell => parseFloat(cell.style.width));
    const minWidth = parseFloat(getComputedStyle(table).minWidth);
    expect(columns).toHaveLength(9);
    expect(columns.reduce((sum, width) => sum + width, 0)).toBeLessThanOrEqual(minWidth);
    expect(minWidth).toBeLessThanOrEqual(69);
  });

  it('opens the campaign at its Reward section when a row is clicked', async () => {
    listReturns([ACTIVE]);
    renderList();

    fireEvent.click(await screen.findByTestId('manage-gears-promotion-row-voice-dec18'));
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ to: '/admin' }));
    expect(lastSearch()).toMatchObject({
      tab: 'email-marketing',
      emailView: 'campaigns',
      emailCampaign: ACTIVE.campaignRef.id,
      campaignSection: 'reward',
    });
  });

  it('opens the campaign from the row menu, and not for a bonus whose campaign was deleted', async () => {
    listReturns([ACTIVE, ORPHAN]);
    renderList();

    await openMenu('voice-dec18');
    fireEvent.click(await screen.findByTestId('manage-gears-promotion-open-voice-dec18'));
    expect(lastSearch()).toMatchObject({ emailCampaign: ACTIVE.campaignRef.id, campaignSection: 'reward' });

    navigate.mockClear();
    const orphan = screen.getByTestId('manage-gears-promotion-row-voice-orphan');
    expect(orphan).toHaveTextContent('Deleted campaign');
    fireEvent.click(orphan);
    expect(navigate).not.toHaveBeenCalled();
    await openMenu('voice-orphan');
    expect(await screen.findByTestId('manage-gears-promotion-open-voice-orphan')).toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('pauses a running bonus with an Undo that resumes it', async () => {
    listReturns([ACTIVE]);
    renderList();

    await openMenu('voice-dec18');
    fireEvent.click(await screen.findByTestId('manage-gears-promotion-pause-voice-dec18'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/admin/gear-promotions/p1/pause', {}));
    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent('Bonus paused.');

    fireEvent.click(screen.getByTestId('undo-toast-undo-btn'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/admin/gear-promotions/p1/resume', {}));
  });

  it('offers Resume for a paused bonus and no changes for a draft, ended or fully claimed one', async () => {
    listReturns([PAUSED, DRAFT, FULL, ORPHAN]);
    renderList();

    await openMenu('voice-paused');
    expect(await screen.findByTestId('manage-gears-promotion-resume-voice-paused')).toBeInTheDocument();
    expect(screen.queryByTestId('manage-gears-promotion-pause-voice-paused')).not.toBeInTheDocument();
    expect(screen.getByTestId('manage-gears-promotion-end-voice-paused')).toBeInTheDocument();

    for (const key of ['voice-early', 'voice-full', 'voice-orphan']) {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      await openMenu(key);
      expect(await screen.findByTestId(`manage-gears-promotion-open-${key}`)).toBeInTheDocument();
      expect(screen.queryByTestId(`manage-gears-promotion-pause-${key}`)).not.toBeInTheDocument();
      expect(screen.queryByTestId(`manage-gears-promotion-end-${key}`)).not.toBeInTheDocument();
    }
  });

  it.each(['active', 'paused'] as const)('offers no changes for an %s bonus past its claim-by', async status => {
    const over = { status, endsAt: '2026-12-12T12:00:00.000Z' };
    listReturns([
      row({ id: 'p9', key: 'voice-over', ...over, claimBy: '2026-12-20T12:00:00.000Z' }),
      row({ id: 'p10', key: 'voice-claimable', ...over, claimBy: '2026-12-20T12:00:01.000Z' }),
    ]);
    renderList();

    await openMenu('voice-over');
    expect(await screen.findByTestId('manage-gears-promotion-open-voice-over')).toBeInTheDocument();
    for (const action of ['pause', 'resume', 'end'])
      expect(screen.queryByTestId(`manage-gears-promotion-${action}-voice-over`)).not.toBeInTheDocument();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await openMenu('voice-claimable');
    expect(await screen.findByTestId('manage-gears-promotion-end-voice-claimable')).toBeInTheDocument();
  });

  it('ends a bonus only after the confirm dialog, and shows a refusal in it', async () => {
    listReturns([ACTIVE]);
    api.post.mockRejectedValueOnce(new Error('That bonus already ended.'));
    renderList();

    await openMenu('voice-dec18');
    fireEvent.click(await screen.findByTestId('manage-gears-promotion-end-voice-dec18'));
    const dialog = await screen.findByTestId('manage-gears-promotion-end-dialog');
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByTestId('manage-gears-promotion-end-dialog-confirm-btn'));
    expect(await screen.findByTestId('manage-gears-promotion-end-error')).toHaveTextContent(
      'That bonus already ended.'
    );

    fireEvent.click(within(dialog).getByTestId('manage-gears-promotion-end-dialog-confirm-btn'));
    await waitFor(() => expect(screen.queryByTestId('manage-gears-promotion-end-dialog')).not.toBeInTheDocument());
    expect(api.post).toHaveBeenLastCalledWith('/api/admin/gear-promotions/p1/end', {});
    expect(await screen.findByTestId('undo-toast-message')).toHaveTextContent('Bonus ended.');
  });

  it('disables Pause and End without the email send permission, naming it', async () => {
    user.current = { isAdmin: false, adminPermissions: ['email:manage'] };
    listReturns([ACTIVE]);
    renderList();

    await openMenu('voice-dec18');
    const pause = await screen.findByTestId('manage-gears-promotion-pause-voice-dec18');
    expect(pause).toHaveAttribute('aria-disabled', 'true');
    expect(pause).toHaveTextContent('Needs the email send permission.');
    expect(screen.getByTestId('manage-gears-promotion-end-voice-dec18')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('manage-gears-promotion-open-voice-dec18')).not.toHaveAttribute('aria-disabled');
  });

  it('shows the empty state with a link to the email campaigns', async () => {
    listReturns([]);
    renderList();

    expect(await screen.findByText('No promotions yet')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('manage-gears-promotions-open-campaigns-btn'));
    expect(lastSearch()).toMatchObject({ tab: 'email-marketing', emailView: 'campaigns' });
    expect(lastSearch().emailCampaign).toBeUndefined();
  });

  it('shows a load failure with Retry', async () => {
    api.get.mockRejectedValueOnce(new Error('network down'));
    renderList();

    expect(await screen.findByText('Could not load promotions.')).toBeInTheDocument();
    listReturns([ACTIVE]);
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(await screen.findByTestId('manage-gears-promotion-row-voice-dec18')).toBeInTheDocument();
  });

  it('shows the missing-permission state and makes no request without a campaign read permission', () => {
    user.current = { isAdmin: false, adminPermissions: ['users:read'] };
    renderList();

    expect(screen.getByTestId('admin-missing-permission-state')).toBeInTheDocument();
    expect(screen.getByText('Promotions')).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalled();
  });
});
