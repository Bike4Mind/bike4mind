import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { ADOPTION_FEATURES, ADOPTION_LABELS, type FeatureAdoption } from '@client/app/utils/featureAdoption';
import { yesterdayUtc } from '@client/app/utils/dateUtils';
import { parseAdminSearch } from '../adminTabParams';
const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  user: { currentUser: { id: 'admin-1', isAdmin: true } as Record<string, unknown> },
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: mocks.get, post: mocks.post } }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: mocks.user.currentUser }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
import { AdoptionView } from './AdoptionView';

const theme = extendTheme({ ...getThemeConfig() });
const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const data: FeatureAdoption = {
  query: { accounts: 'external', client: 'all', days: 7 },
  window: { from: '2026-06-08', to: '2026-06-14', previousFrom: '2026-06-01', previousTo: '2026-06-07' },
  coverage: 'unknown',
  populationOverBudget: false,
  features: ADOPTION_FEATURES.map(feature => ({
    feature,
    label: ADOPTION_LABELS[feature],
    successfulUsers: 1,
    previousUsers: feature === 'chat' ? 1 : null,
    userChange: feature === 'chat' ? 0 : null,
    successfulOperations: 2,
    repeatUsers: feature === 'chat' ? 1 : null,
    repeatDenominator: feature === 'chat' ? 1 : null,
    outcomes:
      feature === 'chat'
        ? {
            coverageSince: '2026-05-20T10:00:00.000Z',
            current: {
              attempted: 4,
              succeeded: 2,
              failed: 1,
              stopped: 0,
              unresolved: 1,
              users: 1,
              failureReasons: [{ reason: 'provider_error', operations: 1 }],
            },
            previous: null,
          }
        : { coverageSince: null, current: null, previous: null },
    release:
      feature === 'chat'
        ? {
            launchedOn: '2026-05-01',
            maturity: 'mature',
            latestEligibility: { available: true, clients: [], plans: 'everyone' },
            current: {
              eligibility: { available: true, clients: [], plans: 'everyone' },
              changedWithin: false,
              eligiblePopulation: 12,
            },
            previous: {
              eligibility: { available: true, clients: [], plans: 'everyone' },
              changedWithin: false,
              eligiblePopulation: 10,
            },
            history: [
              {
                id: 'release-1',
                kind: 'launch',
                effectiveDay: '2026-05-01',
                clients: [],
                plans: 'everyone',
                note: 'Public launch',
                createdAt: '2026-05-01T00:00:00.000Z',
              },
            ],
          }
        : {
            launchedOn: null,
            maturity: 'unknown',
            latestEligibility: null,
            current: { eligibility: null, changedWithin: false, eligiblePopulation: null },
            previous: { eligibility: null, changedWithin: false, eligiblePopulation: null },
            history: [],
          },
    users: [
      {
        userId: USER_ID,
        operations: 2,
        previousOperations: feature === 'chat' ? 1 : 0,
        attempts: feature === 'chat' ? 4 : 0,
        attemptSuccesses: feature === 'chat' ? 2 : 0,
      },
    ],
  })),
};
async function renderView(url = '/admin?tab=event-metrics&eventsView=adoption') {
  const root = createRootRoute();
  const route = createRoute({
    getParentRoute: () => root,
    path: '/admin',
    validateSearch: parseAdminSearch,
    component: AdoptionView,
  });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={theme}>
        <RouterProvider router={router} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return router;
}
beforeEach(() => {
  mocks.user.currentUser = { id: 'admin-1', isAdmin: true };
  mocks.post.mockReset().mockResolvedValue({ data: { id: 'release-2' } });
  mocks.get.mockReset();
  mocks.get.mockImplementation(async (url: string) => {
    const params = new URL(url, 'http://localhost').searchParams;
    if (url.startsWith('/api/admin/analytics/feature-adoption/operations')) {
      const cursor = params.get('cursor');
      return {
        data: {
          receipts: [
            {
              id: cursor ? '64b7f0c2a1b2c3d4e5f60700' : '64b7f0c2a1b2c3d4e5f60799',
              operationId: cursor ? 'quest-older' : 'quest-newer',
              client: 'web',
              outcomeSource: 'quest',
              registryVersion: 1,
              attempts: cursor ? 1 : 2,
              firstAttemptAt: '2026-06-10T08:30:00.000Z',
              lastAttemptAt: '2026-06-10T08:31:00.000Z',
              outcome: cursor ? null : 'failed',
              outcomeReason: cursor ? null : 'provider_error',
              previous: false,
            },
          ],
          nextCursor: cursor ? null : '64b7f0c2a1b2c3d4e5f60799',
        },
      };
    }
    return {
      data: {
        ...data,
        query: {
          accounts: params.get('accounts'),
          client: params.get('client'),
          days: Number(params.get('days')),
          ...(params.get('end') ? { end: params.get('end') } : {}),
        },
      },
    };
  });
});
describe('feature adoption view', () => {
  it('defaults External, displays small repeat cohorts as counts, and explains unavailable coverage', async () => {
    await renderView();
    const row = await screen.findByTestId('adoption-row-chat');
    expect(row).toHaveTextContent('1 / 1');
    expect(screen.getByTestId('adoption-audience-external')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('feature-adoption-view')).toHaveTextContent('Discovery is not measured');
    expect(row).toHaveTextContent('Mature');
    expect(screen.getByTestId('adoption-row-image_edit')).toHaveTextContent('Launch unknown');
    expect(screen.getByTestId('adoption-row-image_edit')).toHaveTextContent('Unavailable');
    expect(row.textContent).not.toContain('%');
    expect(row).toHaveTextContent('2 / 4');
    expect(screen.getByTestId('adoption-row-image_generation')).toHaveTextContent('Unavailable');
    expect(mocks.get).toHaveBeenCalledWith('/api/admin/analytics/feature-adoption?accounts=external&client=all&days=7');
  });
  it('preserves audience/date/client in URLs, feature detail and export', async () => {
    const router = await renderView(
      '/admin?tab=event-metrics&eventsView=adoption&adoptionAccounts=internal&adoptionClient=api&adoptionDays=28&adoptionEnd=2026-06-14&adoptionFeature=chat'
    );
    const detail = await screen.findByTestId('adoption-detail');
    expect(detail).toHaveTextContent(USER_ID);
    expect(screen.getByTestId('adoption-outcomes-current')).toHaveTextContent(
      '4 attempted by 1 user; 2 succeeded, 1 failed, 0 stopped by the user, 1 unresolved. Failure reasons: provider_error (1).'
    );
    expect(screen.getByTestId('adoption-outcomes-previous')).toHaveTextContent('Unavailable');
    expect(within(screen.getByTestId('adoption-users')).getAllByText('2').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId('adoption-close-detail'));
    await waitFor(() => expect(router.state.location.search.adoptionFeature).toBeUndefined());
    fireEvent.click(screen.getByTestId('adoption-detail-chat'));
    await waitFor(() => expect(router.state.location.search.adoptionFeature).toBe('chat'));
    fireEvent.click(screen.getByTestId('adoption-audience-all'));
    await waitFor(() => expect(router.state.location.search.adoptionAccounts).toBe('all'));
    expect(router.state.location.search).toMatchObject({
      adoptionClient: 'api',
      adoptionDays: '28',
      adoptionEnd: '2026-06-14',
      adoptionFeature: 'chat',
    });
    await waitFor(() => expect(screen.getByTestId('adoption-export')).not.toBeDisabled());
    const create = vi.fn(() => 'blob:export');
    const revoke = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: create });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByTestId('adoption-export'));
    const blob = create.mock.calls[0]?.[0] as Blob | undefined;
    expect(blob).toBeDefined();
    const exported = JSON.parse(
      await new Promise<string>(resolve => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsText(blob!);
      })
    );
    expect(exported.query).toEqual({ accounts: 'all', client: 'api', days: 28, end: '2026-06-14' });
    expect(exported.features).toEqual(data.features);
    expect(revoke).toHaveBeenCalledWith('blob:export');
    click.mockRestore();
  });
  it('drills a user down to paginated operation receipts that keep the filters', async () => {
    const router = await renderView(
      '/admin?tab=event-metrics&eventsView=adoption&adoptionAccounts=internal&adoptionFeature=chat'
    );
    fireEvent.click(await screen.findByTestId(`adoption-receipts-${USER_ID}`));
    await waitFor(() => expect(router.state.location.search.adoptionUser).toBe(USER_ID));
    const table = await screen.findByTestId('adoption-receipts-table');
    expect(await within(table).findByText('quest-newer')).toBeInTheDocument();
    expect(table).toHaveTextContent('Failed (provider_error)');
    expect(mocks.get).toHaveBeenCalledWith(
      `/api/admin/analytics/feature-adoption/operations?accounts=internal&client=all&days=7&feature=chat&userId=${USER_ID}`
    );
    fireEvent.click(screen.getByTestId('adoption-receipts-more'));
    expect(await within(table).findByText('quest-older')).toBeInTheDocument();
    expect(table).toHaveTextContent('Unresolved');
    await waitFor(() => expect(screen.queryByTestId('adoption-receipts-more')).not.toBeInTheDocument());
    fireEvent.click(screen.getByTestId('adoption-close-receipts'));
    await waitFor(() => expect(router.state.location.search.adoptionUser).toBeUndefined());
  });
  it('shows launch, eligibility and population, and compares equal windows around a history entry', async () => {
    const router = await renderView('/admin?tab=event-metrics&eventsView=adoption&adoptionFeature=chat');
    expect(await screen.findByTestId('adoption-maturity')).toHaveTextContent(
      'Launched 2026-05-01. Comparison: Mature.'
    );
    expect(screen.getByTestId('adoption-eligibility-current')).toHaveTextContent(
      'All clients; All plans. Eligible population: 12 active users in this audience.'
    );
    expect(screen.getByTestId('adoption-release-history')).toHaveTextContent('Public launch');
    fireEvent.click(screen.getByTestId('adoption-release-actions-release-1'));
    fireEvent.click(await screen.findByTestId('adoption-release-compare-release-1'));
    await waitFor(() => expect(router.state.location.search.adoptionEnd).toBe('2026-05-07'));
    expect(router.state.location.search.adoptionFeature).toBe('chat');
  });
  it('records a release entry with its reason', async () => {
    await renderView('/admin?tab=event-metrics&eventsView=adoption&adoptionFeature=image_edit');
    expect(await screen.findByTestId('adoption-releases')).toHaveTextContent('No release history recorded');
    fireEvent.click(screen.getByTestId('adoption-release-add-btn'));
    fireEvent.change(screen.getByTestId('adoption-release-day-input'), { target: { value: '2026-06-02' } });
    fireEvent.click(screen.getByTestId('adoption-release-client-desktop-checkbox'));
    fireEvent.change(screen.getByTestId('adoption-release-note-input'), { target: { value: 'Desktop beta' } });
    fireEvent.click(screen.getByTestId('adoption-release-dialog-reason-input-preset-0'));
    fireEvent.click(screen.getByTestId('adoption-release-dialog-confirm-btn'));
    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/api/admin/analytics/feature-releases', {
        feature: 'image_edit',
        kind: 'launch',
        effectiveDay: '2026-06-02',
        clients: ['desktop'],
        plans: 'everyone',
        note: 'Desktop beta',
        reason: 'Feature launched',
      })
    );
  });
  it('disables recording for an admin who only holds support access', async () => {
    mocks.user.currentUser = { id: 'support-1', adminPermissions: ['support:read'] };
    await renderView('/admin?tab=event-metrics&eventsView=adoption&adoptionFeature=chat');
    expect(await screen.findByTestId('adoption-release-add-btn')).toBeDisabled();
  });
  it('shows a through-yesterday label and sends no end until a last day is set', async () => {
    const router = await renderView();
    expect(await screen.findByTestId('adoption-end-empty')).toHaveTextContent('Through yesterday');
    expect(screen.queryByTestId('adoption-end')).not.toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledWith('/api/admin/analytics/feature-adoption?accounts=external&client=all&days=7');
    fireEvent.click(screen.getByTestId('adoption-end-set-btn'));
    await waitFor(() => expect(router.state.location.search.adoptionEnd).toBe(yesterdayUtc()));
    expect(screen.getByTestId('adoption-end')).toHaveAttribute('max', yesterdayUtc());
    fireEvent.click(screen.getByTestId('adoption-end-clear-btn'));
    await waitFor(() => expect(router.state.location.search.adoptionEnd).toBeUndefined());
  });
  it('shows loading, failure and invalid-filter states without exporting stale numbers', async () => {
    mocks.get.mockRejectedValue(new Error('Query failed'));
    await renderView();
    expect(screen.getByTestId('feature-adoption-view')).toHaveTextContent('Loading feature adoption');
    expect(await screen.findByTestId('admin-error-state')).toHaveTextContent('Query failed');
    expect(screen.getByTestId('adoption-export')).toBeDisabled();
  });
  it('rejects malformed URL filters without making a request', async () => {
    await renderView('/admin?tab=event-metrics&eventsView=adoption&adoptionDays=999');
    expect(await screen.findByTestId('admin-error-state')).toHaveTextContent('Invalid adoption filters');
    expect(mocks.get).not.toHaveBeenCalled();
  });
  it('reads a feature withdrawn during the current period as not available', async () => {
    const withdrawn: FeatureAdoption = {
      ...data,
      features: data.features.map(row =>
        row.feature === 'chat'
          ? {
              ...row,
              release: {
                ...row.release,
                maturity: 'eligibility_changed',
                latestEligibility: { available: false, clients: [], plans: 'everyone' },
                current: { ...row.release.current, changedWithin: true, eligiblePopulation: null },
              },
            }
          : row
      ),
    };
    mocks.get.mockResolvedValue({ data: withdrawn });
    await renderView();
    expect(await screen.findByTestId('adoption-row-chat')).toHaveTextContent('Not available');
  });
});
