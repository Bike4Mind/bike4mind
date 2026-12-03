import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import React from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';

const mockGet = vi.fn();
const mockPost = vi.fn();
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: (...a: unknown[]) => mockGet(...a), post: (...a: unknown[]) => mockPost(...a) },
}));
const FULL_ADMIN = { id: 'a1', isAdmin: true };
const user = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: user.current }) }));

import { MarginDashboard } from './MarginDashboard';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => {
  const [queryClient] = React.useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
    </QueryClientProvider>
  );
};

const CURRENT_MONTH = new Date().toISOString().slice(0, 7);

const providerRow = (overrides: Partial<Record<string, unknown>> = {}) => ({
  month: '2026-06',
  provider: 'openai',
  requests: 10,
  cogsUsd: 100,
  inputTokens: 1000,
  outputTokens: 500,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  ...overrides,
});

const SETTLEMENT_ROWS = [
  {
    settledBasis: 'provider',
    requests: 2,
    creditsCharged: 90,
    writtenOffCredits: 5,
    inputTokenDelta: -30,
    outputTokenDelta: -10,
    deltaSampleSize: 2,
  },
  {
    settledBasis: 'local',
    requests: 3,
    creditsCharged: 25,
    writtenOffCredits: 0,
    inputTokenDelta: 0,
    outputTokenDelta: 0,
    deltaSampleSize: 0,
  },
];

/** URL-dispatched GET mock; tests override entries per case. */
let responses: Record<string, unknown>;

function setResponses(overrides: Partial<Record<string, unknown>> = {}) {
  responses = {
    'view=model-day': { targetCreditsPerUsd: 1200, rows: [] },
    'view=user': { targetCreditsPerUsd: 1200, rows: [] },
    'view=provider-month': { targetCreditsPerUsd: 1200, rows: [providerRow()] },
    'view=settlement': { targetCreditsPerUsd: 1200, rows: SETTLEMENT_ROWS },
    'view=funding-cohort': { targetCreditsPerUsd: 1200, rows: [] },
    'provider-invoices': { invoices: [] },
    'spend-reconciliation': { reconciliations: [] },
    ...overrides,
  };
  mockGet.mockImplementation((url: string) => {
    const key = Object.keys(responses).find(k => url.includes(k));
    return Promise.resolve({ data: responses[key ?? ''] ?? { rows: [] } });
  });
}

function renderDashboard() {
  return render(
    <TestWrapper>
      <MarginDashboard />
    </TestWrapper>
  );
}

beforeEach(() => {
  user.current = FULL_ADMIN;
});

describe('MarginDashboard invoice reconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setResponses();
    mockPost.mockResolvedValue({ data: { invoice: {} } });
  });

  it('shows an Enter button when a closed month has no invoice', async () => {
    renderDashboard();
    expect(await screen.findByTestId('margin-invoice-enter-2026-06-openai')).toBeEnabled();
    expect(screen.getByTestId('margin-invoice-chip-2026-06-openai')).toHaveTextContent('no invoice');
  });

  it('retries an initial main request failure instead of presenting an empty dashboard', async () => {
    const respond = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url: string) =>
      url.includes('view=model-day') ? Promise.reject(new Error('Initial load failed')) : respond(url)
    );
    renderDashboard();
    expect(await screen.findByTestId('admin-error-state')).toHaveTextContent('Initial load failed');
    mockGet.mockImplementation(respond);
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(await screen.findByTestId('margin-invoice-enter-2026-06-openai')).toBeEnabled();
  });

  it('keeps loaded invoice rows visible when a refresh fails', async () => {
    renderDashboard();
    expect(await screen.findByTestId('margin-invoice-enter-2026-06-openai')).toBeEnabled();
    const respond = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url: string) =>
      url.includes('view=model-day') ? Promise.reject(new Error('Refresh unavailable')) : respond(url)
    );
    fireEvent.click(screen.getByTestId('margin-refresh-btn'));
    expect(await screen.findByTestId('margin-error')).toHaveTextContent('Refresh unavailable');
    expect(screen.getByTestId('margin-invoice-enter-2026-06-openai')).toBeEnabled();
  });

  it('disables entry for the current (partial) month', async () => {
    setResponses({
      'view=provider-month': { targetCreditsPerUsd: 1200, rows: [providerRow({ month: CURRENT_MONTH })] },
    });
    renderDashboard();
    expect(await screen.findByTestId(`margin-invoice-enter-${CURRENT_MONTH}-openai`)).toBeDisabled();
  });

  it.each([
    [981, 'match'], // 1.9% of invoice
    [979, 'review'], // 2.1%
    [901, 'review'], // 9.9%
    [899, 'gap'], // 10.1%
  ])('classifies cogs %s against a 1000 USD invoice as %s', async (cogsUsd, label) => {
    setResponses({
      'view=provider-month': { targetCreditsPerUsd: 1200, rows: [providerRow({ cogsUsd })] },
      'provider-invoices': { invoices: [{ month: '2026-06', provider: 'openai', invoiceUsd: 1000, note: 'INV-1' }] },
    });
    renderDashboard();
    expect(await screen.findByTestId('margin-invoice-chip-2026-06-openai')).toHaveTextContent(label);
  });

  it('disables invoice entry for a delegate without settings:manage', async () => {
    user.current = { id: 'd1', isAdmin: false, adminPermissions: ['support:read', 'credits:adjust'] };
    setResponses({
      'view=provider-month': {
        targetCreditsPerUsd: 1200,
        rows: [providerRow(), providerRow({ provider: 'anthropic' })],
      },
      'provider-invoices': { invoices: [{ month: '2026-06', provider: 'anthropic', invoiceUsd: 100, note: 'INV-1' }] },
    });
    renderDashboard();
    const enter = await screen.findByTestId('margin-invoice-enter-2026-06-openai');
    expect(enter).toBeDisabled();
    expect(enter.closest('[data-testid="admin-missing-permission-action"]')).toHaveAttribute(
      'aria-label',
      expect.stringContaining('settings:manage')
    );
    fireEvent.click(screen.getByTestId('margin-invoice-chip-2026-06-anthropic'));
    expect(screen.queryByTestId('margin-invoice-modal')).toBeNull();
  });

  it('keeps invoice entry enabled for a settings:manage delegate', async () => {
    user.current = { id: 'd2', isAdmin: false, adminPermissions: ['support:read', 'settings:manage'] };
    renderDashboard();
    expect(await screen.findByTestId('margin-invoice-enter-2026-06-openai')).toBeEnabled();
    expect(screen.queryByTestId('admin-missing-permission-action')).toBeNull();
  });

  it('renders the entered invoice amount and the signed delta', async () => {
    setResponses({
      'provider-invoices': { invoices: [{ month: '2026-06', provider: 'openai', invoiceUsd: 105, note: 'INV-1' }] },
    });
    renderDashboard();
    const cell = await screen.findByTestId('margin-invoice-cell-2026-06-openai');
    expect(cell).toHaveTextContent('$105.00');
    expect(screen.getByTestId('margin-invoice-delta-2026-06-openai')).toHaveTextContent('+$5.00');
  });

  it('submits an entry with a required note and refreshes', async () => {
    renderDashboard();
    fireEvent.click(await screen.findByTestId('margin-invoice-enter-2026-06-openai'));
    const modal = await screen.findByTestId('margin-invoice-modal');

    const save = screen.getByTestId('margin-invoice-save-btn');
    expect(save).toBeDisabled(); // empty amount + note

    fireEvent.change(within(modal).getByTestId('margin-invoice-usd-input').querySelector('input')!, {
      target: { value: '412.30' },
    });
    expect(save).toBeDisabled(); // note still empty

    fireEvent.change(within(modal).getByTestId('margin-invoice-note-input').querySelector('textarea')!, {
      target: { value: 'INV-1, Jun 1-30' },
    });
    expect(save).toBeEnabled();

    fireEvent.click(save);
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith('/api/admin/provider-invoices', {
        month: '2026-06',
        provider: 'openai',
        invoiceUsd: 412.3,
        note: 'INV-1, Jun 1-30',
      })
    );
    // Successful save refetches (initial load + refresh).
    await waitFor(() =>
      expect(mockGet.mock.calls.filter(c => String(c[0]).includes('provider-invoices'))).toHaveLength(2)
    );
  });

  it('surfaces a failed save inside the modal', async () => {
    mockPost.mockRejectedValue({ response: { data: { error: 'note is required' } } });
    renderDashboard();
    fireEvent.click(await screen.findByTestId('margin-invoice-enter-2026-06-openai'));
    const modal = await screen.findByTestId('margin-invoice-modal');
    fireEvent.change(within(modal).getByTestId('margin-invoice-usd-input').querySelector('input')!, {
      target: { value: '10' },
    });
    fireEvent.change(within(modal).getByTestId('margin-invoice-note-input').querySelector('textarea')!, {
      target: { value: 'x' },
    });
    fireEvent.click(screen.getByTestId('margin-invoice-save-btn'));
    expect(await within(modal).findByTestId('margin-invoice-modal-error')).toHaveTextContent('note is required');
  });
});

describe('MarginDashboard ratio tolerance bands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setResponses();
    mockPost.mockResolvedValue({ data: { invoice: {} } });
  });

  const modelDayRow = (creditsCharged: number) => ({
    day: '2026-07-14',
    provider: 'anthropic',
    model: 'claude-x',
    requests: 1,
    cogsUsd: 1,
    creditsCharged,
  });

  // Target 1200, margin 1.2 -> break-even 1000. Bands: green within +/-2%
  // (1176-1224), yellow down to break-even and up to +20% (1440), red beyond.
  it.each([
    [1200, 'colorSuccess'],
    [1176, 'colorSuccess'],
    [1224, 'colorSuccess'],
    [1175, 'colorWarning'],
    [1000, 'colorWarning'],
    [999, 'colorDanger'],
    [1440, 'colorWarning'],
    [1441, 'colorDanger'],
  ])('renders credits %s per $1 with %s', async (credits, colorClass) => {
    setResponses({
      'view=model-day': { targetCreditsPerUsd: 1200, rows: [modelDayRow(credits)] },
    });
    renderDashboard();
    const table = await screen.findByTestId('margin-model-day-table');
    expect(within(table).getByTestId('margin-ratio-chip').className).toContain(colorClass);
  });

  it('keeps zero-cost rows neutral', async () => {
    setResponses({
      'view=model-day': { targetCreditsPerUsd: 1200, rows: [{ ...modelDayRow(10), cogsUsd: 0 }] },
    });
    renderDashboard();
    const table = await screen.findByTestId('margin-model-day-table');
    expect(within(table).getByTestId('margin-ratio-chip')).toHaveTextContent('n/a');
  });
});

describe('MarginDashboard search and filter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setResponses();
    mockPost.mockResolvedValue({ data: { invoice: {} } });
  });

  const userRow = (userId: string, userName: string) => ({
    userId,
    userName,
    requests: 1,
    cogsUsd: 0.01,
    creditsCharged: 12,
  });

  it('filters the by-user table by name search', async () => {
    setResponses({
      'view=user': { targetCreditsPerUsd: 1200, rows: [userRow('u1', 'Alice Doe'), userRow('u2', 'Bob Ray')] },
    });
    renderDashboard();
    const table = await screen.findByTestId('margin-user-table');
    expect(within(table).getByText('Alice Doe')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('margin-user-search'), {
      target: { value: 'bob' },
    });
    expect(within(table).queryByText('Alice Doe')).not.toBeInTheDocument();
    expect(within(table).getByText('Bob Ray')).toBeInTheDocument();
  });

  it('filters the model-day and provider-month tables by provider', async () => {
    setResponses({
      'view=model-day': {
        targetCreditsPerUsd: 1200,
        rows: [
          {
            day: '2026-07-14',
            provider: 'anthropic',
            model: 'claude-x',
            requests: 1,
            cogsUsd: 1,
            creditsCharged: 1200,
          },
          { day: '2026-07-14', provider: 'openai', model: 'gpt-x', requests: 1, cogsUsd: 1, creditsCharged: 1200 },
        ],
      },
      'view=provider-month': {
        targetCreditsPerUsd: 1200,
        rows: [providerRow(), providerRow({ provider: 'anthropic' })],
      },
    });
    renderDashboard();
    await screen.findByTestId('margin-model-day-table');
    fireEvent.change(screen.getByTestId('margin-provider-filter'), {
      target: { value: 'openai' },
    });
    const modelTable = screen.getByTestId('margin-model-day-table');
    expect(within(modelTable).queryByText('claude-x')).not.toBeInTheDocument();
    expect(within(modelTable).getByText('gpt-x')).toBeInTheDocument();
    const monthTable = screen.getByTestId('margin-provider-month-table');
    expect(within(monthTable).queryByText('anthropic')).not.toBeInTheDocument();
  });

  it('shows the executed model for substituted rows and filters on the executed provider', async () => {
    const base = { day: '2026-07-14', requests: 1, cogsUsd: 1, creditsCharged: 1200 };
    setResponses({
      'view=model-day': {
        targetCreditsPerUsd: 1200,
        rows: [
          { ...base, provider: 'anthropic', model: 'claude-x', executedProvider: 'openai', executedModel: 'gpt-mini' },
          {
            ...base,
            provider: 'anthropic',
            model: 'claude-y',
            executedProvider: 'anthropic',
            executedModel: 'claude-y',
          },
        ],
      },
    });
    renderDashboard();
    const table = await screen.findByTestId('margin-model-day-table');
    expect(within(table).getByText('openai / gpt-mini')).toBeInTheDocument();
    const cells = within(table).getAllByTestId('margin-executed-model-cell');
    expect(cells.map(c => c.textContent)).toEqual(['openai / gpt-mini', '-']);

    fireEvent.change(screen.getByTestId('margin-provider-filter'), {
      target: { value: 'openai' },
    });
    expect(within(table).getByText('claude-x')).toBeInTheDocument();
    expect(within(table).queryByText('claude-y')).not.toBeInTheDocument();
  });
});

describe('MarginDashboard settlement basis section', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setResponses();
    mockPost.mockResolvedValue({ data: { invoice: {} } });
  });

  it('renders one row per basis with average token deltas', async () => {
    renderDashboard();
    const table = await screen.findByTestId('margin-settlement-table');
    const provider = within(table).getByTestId('margin-settlement-row-provider');
    // Averages: -30/2 and -10/2.
    expect(provider).toHaveTextContent('-15');
    expect(provider).toHaveTextContent('-5');
    const local = within(table).getByTestId('margin-settlement-row-local');
    expect(local).toHaveTextContent('n/a'); // deltaSampleSize 0
  });
});

describe('MarginDashboard funding cohort section', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setResponses();
    mockPost.mockResolvedValue({ data: { invoice: {} } });
  });

  const cohortRow = (overrides: Partial<Record<string, unknown>> = {}) => ({
    cohortWeek: '2026-07-06T00:00:00.000Z',
    accounts: 1234,
    costUsd: { granted: 3, purchased: 1, subscription: 0, unknown: 0 },
    credits: { granted: 300, purchased: 100, subscription: 0, unknown: 0 },
    unattributedCostUsd: 0.5,
    platformCostUsd: 0,
    ...overrides,
  });

  it('renders a cohort row with formatted values and granted share', async () => {
    setResponses({ 'view=funding-cohort': { targetCreditsPerUsd: 1200, rows: [cohortRow()] } });
    renderDashboard();
    const row = await screen.findByTestId('margin-funding-cohort-row-2026-07-06');
    expect(row).toHaveTextContent('1,234');
    expect(row).toHaveTextContent('$3.00');
    expect(row).toHaveTextContent('$0.50');
    expect(screen.getByTestId('margin-funding-cohort-share-2026-07-06')).toHaveTextContent('75%');
  });

  it('keeps platform operations separate from unattributed cost and granted share', async () => {
    setResponses({
      'view=funding-cohort': { targetCreditsPerUsd: 1200, rows: [cohortRow({ platformCostUsd: 8.25 })] },
    });
    renderDashboard();

    expect(await screen.findByTestId('margin-funding-cohort-platform-2026-07-06')).toHaveTextContent('$8.25');
    expect(screen.getByTestId('margin-funding-cohort-row-2026-07-06')).toHaveTextContent('$0.50');
    expect(screen.getByTestId('margin-funding-cohort-share-2026-07-06')).toHaveTextContent('75%');
    expect(screen.getByRole('columnheader', { name: 'Platform operations $' })).toBeInTheDocument();
  });

  it('labels a cohort whose user record is gone as Unknown', async () => {
    setResponses({ 'view=funding-cohort': { targetCreditsPerUsd: 1200, rows: [cohortRow({ cohortWeek: null })] } });
    renderDashboard();
    expect(await screen.findByTestId('margin-funding-cohort-row-Unknown')).toHaveTextContent('Unknown');
  });

  it('shows a dash for granted share when no cost is attributed', async () => {
    setResponses({
      'view=funding-cohort': {
        targetCreditsPerUsd: 1200,
        rows: [cohortRow({ costUsd: { granted: 0, purchased: 0, subscription: 0, unknown: 0 } })],
      },
    });
    renderDashboard();
    expect(await screen.findByTestId('margin-funding-cohort-share-2026-07-06')).toHaveTextContent('-');
  });

  it('shows its own error and keeps the other sections when the cohort view fails', async () => {
    const respond = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url: string) =>
      url.includes('view=funding-cohort')
        ? Promise.reject({ response: { data: { error: 'aggregation timed out' } } })
        : respond(url)
    );
    renderDashboard();
    expect(await screen.findByTestId('admin-error-state')).toHaveTextContent('aggregation timed out');
    expect(screen.getByTestId('margin-invoice-enter-2026-06-openai')).toBeEnabled();
    expect(screen.queryByTestId('margin-error')).not.toBeInTheDocument();
  });
});

describe('MarginDashboard loading cost', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serves a return to the tab from cache instead of re-running every margin view', async () => {
    setResponses({ 'spend-reconciliation': { reconciliations: [] } });
    const Toggle = ({ shown }: { shown: boolean }) => <TestWrapper>{shown && <MarginDashboard />}</TestWrapper>;
    const { rerender } = render(<Toggle shown />);
    expect(await screen.findByTestId('margin-invoice-enter-2026-06-openai')).toBeEnabled();
    const callsAfterFirstVisit = mockGet.mock.calls.length;

    rerender(<Toggle shown={false} />);
    rerender(<Toggle shown />);

    expect(await screen.findByTestId('margin-invoice-enter-2026-06-openai')).toBeEnabled();
    expect(mockGet.mock.calls.slice(callsAfterFirstVisit).map(c => c[0])).toEqual([]);
  });

  it('renders one page of a large per-user list, not every user', async () => {
    setResponses({
      'view=user': {
        targetCreditsPerUsd: 1200,
        rows: Array.from({ length: 60 }, (_, index) => ({
          userId: `u${index}`,
          userName: `User ${index}`,
          requests: 1,
          cogsUsd: 1,
          creditsCharged: 1,
        })),
      },
    });
    renderDashboard();

    const table = await screen.findByTestId('margin-user-table');
    await waitFor(() => expect(within(table).getAllByRole('row').slice(1)).toHaveLength(25));
  });

  it('renders one page of a large model-by-day list, not every row', async () => {
    setResponses({
      'view=model-day': {
        targetCreditsPerUsd: 1200,
        rows: Array.from({ length: 60 }, (_, index) => ({
          day: '2026-06-01',
          provider: 'openai',
          model: `model-${index}`,
          requests: 1,
          cogsUsd: 1,
          creditsCharged: 1,
        })),
      },
    });
    renderDashboard();

    const table = await screen.findByTestId('margin-model-day-table');
    await waitFor(() => expect(within(table).getAllByRole('row').slice(1)).toHaveLength(25));
  });

  it('returns the by-user table to the first page when the search changes', async () => {
    setResponses({
      'view=user': {
        targetCreditsPerUsd: 1200,
        rows: Array.from({ length: 60 }, (_, index) => ({
          userId: `u${index}`,
          userName: `User ${index}`,
          requests: 1,
          cogsUsd: 1,
          creditsCharged: 1,
        })),
      },
    });
    renderDashboard();

    await screen.findByText(/1 to 25 of 60/);
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(await screen.findByText(/26 to 50 of 60/)).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('margin-user-search'), { target: { value: 'user' } });
    expect(await screen.findByText(/1 to 25 of 60/)).toBeInTheDocument();
  });
});

describe('MarginDashboard reconciliation banner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders a chip per provider from the latest reconciliation', async () => {
    setResponses({
      'spend-reconciliation': {
        reconciliations: [
          {
            month: '2026-06',
            provider: 'openai',
            providerUsd: 100,
            internalUsd: 99,
            deltaUsd: -1,
            deltaPct: 1,
          },
        ],
      },
    });
    renderDashboard();
    expect(await screen.findByTestId('reconciliation-chip-openai')).toBeInTheDocument();
  });

  it('shows its own error with a retry and keeps the margin sections', async () => {
    setResponses();
    const respond = mockGet.getMockImplementation()!;
    let failing = true;
    mockGet.mockImplementation((url: string) =>
      failing && url.includes('spend-reconciliation') ? Promise.reject(new Error('boom')) : respond(url)
    );
    renderDashboard();
    expect(await screen.findByTestId('reconciliation-banner-error')).toHaveTextContent('boom');
    expect(await screen.findByTestId('margin-invoice-enter-2026-06-openai')).toBeEnabled();

    failing = false;
    fireEvent.click(screen.getByTestId('reconciliation-banner-retry'));
    await waitFor(() => expect(screen.queryByTestId('reconciliation-banner-error')).not.toBeInTheDocument());
  });
});
