import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import LakeSettingsSheet from './LakeSettingsSheet';
import type { LakeSettingsSheetTab } from './lakePageSearch';
import type { EditableLake } from './useLakeSettingsForm';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() }));

vi.mock('@client/app/contexts/AdminSettingsContext', () => ({
  useAdminSettings: () => ({ getSetting: (_key: string, fallback = '') => fallback }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: h.get, post: h.post, put: h.put, delete: h.del },
}));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useFeatureFlags: (names: string[]) => Object.fromEntries(names.map(n => [n, false])),
}));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({
  useAccounts: () => ({ accounts: [], selectedAccount: null }),
}));
vi.mock('@client/app/hooks/data/useActivatablePrompts', () => ({
  useActivatablePrompts: () => ({ data: [], isLoading: false, isError: false }),
}));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ useModelInfo: () => ({ data: [], isLoading: false }) }));
// Starting a test chat navigates and opens a session; nothing here starts one.
vi.mock('@client/app/hooks/useStartChatWithLake', () => ({ useStartChatWithLakes: () => vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const appTheme = extendTheme({ ...getThemeConfig() });

const LAKE: EditableLake = {
  id: 'lake-2',
  name: 'Open Lake',
  description: 'desc',
  requiredUserTag: '',
  requiredEntitlement: '',
  organizationId: '',
  isPublic: false,
  systemPrompt: '',
  preferredSystemPromptId: '',
  groundingMode: 'retrieve',
  origin: 'curated',
  requiredPassageTokenTarget: null,
  lakeMemoryEnabled: false,
  injectPromptForReaders: false,
  canManage: true,
  isOwn: true,
  embeddingSpendMicroUsd: 0,
};

// Held: more proposals waiting than the schedule's backlog limit, which is when Research offers the link.
const HELD_CONFIG = {
  id: 'config-1',
  dataLakeId: 'lake-2',
  name: 'Weekly sweep',
  trigger: 'on_demand',
  createdByUserId: 'user-1',
  query: 'coastal erosion',
  model: 'gpt-4.1-mini',
  maxResults: 10,
  maxProposals: 5,
  recencyDays: 30,
  trustedDomains: [],
  reviewDomains: ['example.com'],
  unlistedSources: 'drop',
  allowedDomains: ['example.com'],
  blockedDomains: [],
  minRelevance: 0.6,
  costCeilingMicroUsd: 50_000,
  proposedTags: ['research'],
  lastRunAt: null,
  cadence: 'weekly',
  reviewBacklogLimit: 5,
};

const routeGet = (url: string) => {
  if (url.endsWith('/research/configs')) return Promise.resolve({ data: { data: [HELD_CONFIG], pendingProposals: 9 } });
  if (url.endsWith('/research/runs')) return Promise.resolve({ data: { data: [] } });
  return Promise.reject(Object.assign(new Error('not found'), { isAxiosError: true, response: { status: 404 } }));
};

const renderSheet = (
  lake: EditableLake | null = LAKE,
  onReviewProposals?: () => void,
  initialTab?: LakeSettingsSheetTab
) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onClose = vi.fn();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
    </QueryClientProvider>
  );
  const view = render(
    <LakeSettingsSheet lake={lake} onClose={onClose} onReviewProposals={onReviewProposals} initialTab={initialTab} />,
    { wrapper: Wrapper }
  );
  return { onClose, view };
};

const typeIn = async (user: ReturnType<typeof userEvent.setup>, el: Element, text: string) => {
  await user.click(el);
  await user.paste(text);
};

describe('LakeSettingsSheet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.get.mockImplementation(routeGet);
    h.put.mockImplementation((_url: string, body: object) => Promise.resolve({ data: { ...LAKE, ...body } }));
    h.post.mockResolvedValue({ data: LAKE });
  });

  it('makes no call while closed', () => {
    renderSheet(null);
    expect(screen.queryByTestId('lake-settings-sheet-tablist')).toBeNull();
    expect(h.get).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it('opens on the initialTab when one is given', async () => {
    renderSheet(LAKE, undefined, 'research');
    await waitFor(() =>
      expect(screen.getByTestId('lake-settings-sheet-tab-research')).toHaveAttribute('aria-selected', 'true')
    );
    expect(screen.getByTestId('lake-settings-sheet-tab-settings')).toHaveAttribute('aria-selected', 'false');
  });

  it('lands on a different initialTab when it is reopened with one', async () => {
    const { view } = renderSheet(LAKE, undefined, 'research');
    await waitFor(() =>
      expect(screen.getByTestId('lake-settings-sheet-tab-research')).toHaveAttribute('aria-selected', 'true')
    );
    view.rerender(<LakeSettingsSheet lake={null} onClose={vi.fn()} initialTab="research" />);
    view.rerender(<LakeSettingsSheet lake={LAKE} onClose={vi.fn()} initialTab="history" />);
    await waitFor(() =>
      expect(screen.getByTestId('lake-settings-sheet-tab-history')).toHaveAttribute('aria-selected', 'true')
    );
  });

  it('opens on Settings with every manager tab, and reads no tab data until a tab is opened', () => {
    renderSheet();
    expect(screen.getByTestId('lake-settings-sheet-tab-settings')).toHaveAttribute('aria-selected', 'true');
    for (const tab of ['research', 'spend', 'history', 'access']) {
      expect(screen.getByTestId(`lake-settings-sheet-tab-${tab}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId('datalake-settings-name').querySelector('input')).toHaveValue('Open Lake');
    expect(h.get).not.toHaveBeenCalled();
  });

  it('is full width on a phone', () => {
    renderSheet();
    // jsdom applies no media queries, so this is the base (phone) rule; `sm` and up cap it at 44rem.
    expect(window.getComputedStyle(screen.getByTestId('lake-settings-sheet')).width).toBe('100%');
  });

  it('going public with a settings change saves the settings first, then the visibility', async () => {
    const user = userEvent.setup({ delay: null });
    const { onClose } = renderSheet();
    await user.click(screen.getByRole('radio', { name: 'Public' }));
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));
    await user.click(screen.getByTestId('datalake-publish-confirm-btn'));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledWith(
      '/api/data-lakes/lake-2',
      expect.objectContaining({ name: 'Open Lake renamed' })
    );
    expect(h.post).toHaveBeenCalledWith('/api/data-lakes/lake-2/visibility', expect.anything());
    expect(h.put.mock.invocationCallOrder[0]).toBeLessThan(h.post.mock.invocationCallOrder[0]);
  });

  it('leaving public with a settings change saves the visibility first, then the settings', async () => {
    const user = userEvent.setup({ delay: null });
    const { onClose } = renderSheet({ ...LAKE, isPublic: true });
    await user.click(screen.getByRole('radio', { name: 'Private' }));
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(h.post).toHaveBeenCalledWith('/api/data-lakes/lake-2/visibility', expect.anything());
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.post.mock.invocationCallOrder[0]).toBeLessThan(h.put.mock.invocationCallOrder[0]);
  });

  it('shows no visibility or gate fields on a platform lake', () => {
    renderSheet({ ...LAKE, ownerKind: 'platform' });
    expect(screen.getByTestId('datalake-settings-name')).toBeInTheDocument();
    for (const id of ['datalake-settings-visibility', 'datalake-settings-usertag', 'datalake-settings-entitlement']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
  });

  it('saves a platform lake without any visibility or gate change', async () => {
    const user = userEvent.setup({ delay: null });
    const { onClose } = renderSheet({ ...LAKE, ownerKind: 'platform', requiredUserTag: 'Staff' });
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('datalake-settings-save-btn'));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(h.put).toHaveBeenCalledTimes(1);
    const body = h.put.mock.calls[0][1] as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'Open Lake renamed' });
    expect(body).not.toHaveProperty('requiredUserTag');
    expect(body).not.toHaveProperty('requiredEntitlement');
    expect(h.post).not.toHaveBeenCalledWith(expect.stringContaining('/visibility'), expect.anything());
  });

  it('asks before closing with unsaved settings', async () => {
    const user = userEvent.setup({ delay: null });
    const { onClose } = renderSheet();
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('lake-settings-sheet-close-btn'));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-discard-confirm')).toBeInTheDocument();
    await user.click(screen.getByTestId('datalake-discard-confirm-btn'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('asks before closing on Escape with unsaved settings', async () => {
    const user = userEvent.setup({ delay: null });
    const { onClose } = renderSheet();
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.keyboard('{Escape}');

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-discard-confirm')).toBeInTheDocument();
  });

  it('names the dialog after the lake settings heading', () => {
    renderSheet();
    expect(screen.getByRole('dialog', { name: /Settings - Open Lake/ })).toBeInTheDocument();
  });

  it('asks before closing with an unsaved research draft left on another tab', async () => {
    const user = userEvent.setup({ delay: null });
    const { onClose } = renderSheet();
    await user.click(screen.getByTestId('lake-settings-sheet-tab-research'));
    await user.click(await screen.findByTestId('datalake-research-new-btn'));
    await typeIn(user, screen.getByTestId('datalake-research-name-input'), 'Monthly sweep');
    await user.click(screen.getByTestId('lake-settings-sheet-tab-settings'));
    await user.click(screen.getByTestId('lake-settings-sheet-close-btn'));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-discard-confirm')).toBeInTheDocument();
  });

  it('closes without asking when nothing changed', async () => {
    const user = userEvent.setup({ delay: null });
    const { onClose } = renderSheet();
    await user.click(screen.getByTestId('lake-settings-sheet-close-btn'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('datalake-discard-confirm')).toBeNull();
  });

  it('Review proposals closes the sheet, then hands off', async () => {
    const user = userEvent.setup({ delay: null });
    const onReviewProposals = vi.fn();
    const { onClose } = renderSheet(LAKE, onReviewProposals);
    await user.click(screen.getByTestId('lake-settings-sheet-tab-research'));
    await user.click(await screen.findByTestId('datalake-research-review-proposals-link'));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onReviewProposals).toHaveBeenCalledTimes(1);
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(onReviewProposals.mock.invocationCallOrder[0]);
  });

  it('Review proposals with unsaved settings asks first, and hands off only after the discard', async () => {
    const user = userEvent.setup({ delay: null });
    const onReviewProposals = vi.fn();
    const { onClose } = renderSheet(LAKE, onReviewProposals);
    await typeIn(user, screen.getByTestId('datalake-settings-name'), ' renamed');
    await user.click(screen.getByTestId('lake-settings-sheet-tab-research'));
    await user.click(await screen.findByTestId('datalake-research-review-proposals-link'));

    expect(screen.getByTestId('datalake-discard-confirm')).toBeInTheDocument();
    expect(onReviewProposals).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('datalake-discard-keep-btn'));
    expect(onReviewProposals).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('datalake-research-review-proposals-link'));
    await user.click(screen.getByTestId('datalake-discard-confirm-btn'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onReviewProposals).toHaveBeenCalledTimes(1);
  });

  it('shows no manager tabs and no Review proposals hand-off to a non-manager', () => {
    renderSheet({ ...LAKE, canManage: false, embeddingSpendMicroUsd: undefined });
    expect(screen.queryByTestId('lake-settings-sheet-tablist')).toBeInTheDocument();
    for (const tab of ['research', 'spend', 'history', 'access']) {
      expect(screen.queryByTestId(`lake-settings-sheet-tab-${tab}`)).toBeNull();
    }
    expect(h.get).not.toHaveBeenCalled();
  });
});
