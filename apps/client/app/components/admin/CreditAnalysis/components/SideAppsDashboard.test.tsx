import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import React from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { SideAppsResponse, SideAppUsersResponse } from '@client/shared/sideApps';

const mockUseSideApps = vi.fn();
const mockUseSideAppUsers = vi.fn();
const mockDownloadApps = vi.fn();
const mockDownloadUsers = vi.fn();
const mockNavigate = vi.fn();
let mockSearch: Record<string, unknown> = {};

vi.mock('@tanstack/react-router', () => ({
  useSearch: () => mockSearch,
  useNavigate: () => mockNavigate,
}));

vi.mock('../hooks/useSideApps', () => ({
  useSideApps: (...args: unknown[]) => mockUseSideApps(...args),
  useSideAppUsers: (...args: unknown[]) => mockUseSideAppUsers(...args),
}));
vi.mock('../utils/sideAppsCsv', () => ({
  downloadSideAppsCsv: (...args: unknown[]) => mockDownloadApps(...args),
  downloadSideAppUsersCsv: (...args: unknown[]) => mockDownloadUsers(...args),
}));
vi.mock('./ViewUserProfile', () => ({
  default: ({ userId }: { userId: string }) => <button data-testid={`view-profile-${userId}`}>View</button>,
}));
vi.mock('recharts', async importOriginal => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { SideAppsDashboard } from './SideAppsDashboard';
import { useCreditAnalysisStore } from '../store';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const refusals = (reasons: { reason: string; class: 'policy' | 'app_fault' | 'our_fault'; count: number }[]) => ({
  total: reasons.reduce((sum, entry) => sum + entry.count, 0),
  byClass: { policy: 0, app_fault: 0, our_fault: 0 },
  byReason: reasons,
});

const response: SideAppsResponse = {
  days: 30,
  spendWindowDays: 30,
  requestWindowDays: 30,
  attributionStartedAt: '2026-10-01T00:00:00.000Z',
  totals: {
    credits: 60,
    activeUsers: 3,
    byTier: { paid: 10, unpaid: 30, org: 15, unrecorded: 5 },
    unpaidShare: 0.75,
    outcomes: { completed: 8, failed: 1, interrupted: 1, failureRate: 0.2 },
    daily: [{ day: '2026-11-16', credits: 60 }],
  },
  apps: [
    {
      clientId: 'app-a',
      name: 'App A',
      spend: {
        credits: 60,
        payingUsers: 3,
        byTier: { paid: 10, unpaid: 30, org: 15, unrecorded: 5 },
        daily: [],
      },
      requests: { total: 10, byTier: { paid: 4, unpaid: 4, unrecorded: 2 }, byEndpoint: [] },
      outcomes: { completed: 8, failed: 1, interrupted: 1, failureRate: 0.2 },
      topFailureCodes: [{ code: 'http_503', count: 1 }],
      refusals: refusals([{ reason: 'scope_exceeded', class: 'policy', count: 2 }]),
    },
  ],
  unknownClient: refusals([{ reason: 'unknown_client', class: 'our_fault', count: 4 }]),
};

const usersResponse: SideAppUsersResponse = {
  clientId: 'app-a',
  name: 'App A',
  days: 30,
  spendWindowDays: 30,
  requestWindowDays: 30,
  attributionStartedAt: null,
  totalUsers: 1,
  limit: 200,
  unattributedOrgCredits: 3,
  users: [
    {
      userId: 'u1',
      name: 'User One',
      email: 'one@example.test',
      currentTier: 'unknown',
      credits: 20,
      creditsByTier: { paid: 20, unpaid: 0, org: 0, unrecorded: 0 },
      requests: 5,
      requestsByEndpoint: [{ endpoint: '/api/x', count: 5 }],
      failedRequests: 1,
      refusals: 0,
      lastUsedAt: '2026-11-16T00:00:00.000Z',
      topModels: [{ model: 'model-a', credits: 20 }],
    },
  ],
};

const ready = (data: unknown) => ({
  data,
  isLoading: false,
  isFetching: false,
  error: null,
  refetch: vi.fn(),
});

beforeEach(() => {
  vi.clearAllMocks();
  useCreditAnalysisStore.setState({ sideAppClientId: null });
  mockSearch = {};
  mockUseSideApps.mockReturnValue(ready(response));
  mockUseSideAppUsers.mockReturnValue(ready(undefined));
});

const renderDashboard = () =>
  render(
    <TestWrapper>
      <SideAppsDashboard />
    </TestWrapper>
  );

const navigatedSearch = (call: number, previous: Record<string, unknown> = { tab: 'credit-analytics' }) =>
  (mockNavigate.mock.calls[call][0] as { search: (p: Record<string, unknown>) => unknown }).search(previous);

describe('SideAppsDashboard', () => {
  it('shows the key numbers, the window note and an app row', () => {
    renderDashboard();
    const strip = screen.getByTestId('admin-stat-strip');
    expect(strip).toHaveTextContent('75.0%');
    expect(strip).toHaveTextContent('20.0%');
    expect(screen.getByTestId('side-apps-note')).toHaveTextContent(/at most 90 days/);
    expect(screen.getByTestId('side-apps-row-app-a')).toHaveTextContent('App A');
    expect(screen.getByTestId('side-apps-failure-rate-app-a')).toHaveAttribute('title', 'http_503: 1');
    expect(screen.queryByTestId('side-apps-drilldown')).toBeNull();
  });

  it('lists the unknown client counter as its own refusal row', () => {
    renderDashboard();
    const table = screen.getByTestId('side-apps-refusal-table');
    expect(table).toHaveTextContent('Unknown client');
    expect(table).toHaveTextContent('unknown_client');
    expect(table).toHaveTextContent('scope_exceeded');
  });

  it('shows a loading state', () => {
    mockUseSideApps.mockReturnValue({ ...ready(undefined), isLoading: true });
    renderDashboard();
    expect(screen.getByTestId('side-apps-loading')).toBeInTheDocument();
  });

  it('shows an error state with retry', () => {
    mockUseSideApps.mockReturnValue({ ...ready(undefined), error: new Error('boom') });
    renderDashboard();
    expect(screen.getByText('boom')).toBeInTheDocument();
  });

  it('shows the empty state when no app has activity', () => {
    mockUseSideApps.mockReturnValue(
      ready({
        ...response,
        totals: { ...response.totals, credits: 0, unpaidShare: null },
        apps: [],
        unknownClient: refusals([]),
      })
    );
    renderDashboard();
    expect(screen.getByText('No side app activity in this window')).toBeInTheDocument();
    expect(screen.getByText('No spend in this window.')).toBeInTheDocument();
  });

  it('opens the per-user table for a preselected client and reports unknown tiers as unknown', () => {
    useCreditAnalysisStore.setState({ sideAppClientId: 'app-a' });
    mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
    renderDashboard();
    expect(mockUseSideAppUsers).toHaveBeenCalledWith('app-a', 30);
    expect(screen.getByTestId('side-apps-user-tier-u1')).toHaveTextContent('unknown');
    expect(screen.getByTestId('view-profile-u1')).toBeInTheDocument();
    expect(screen.getByTestId('side-apps-unattributed-org')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('side-apps-close-btn'));
    expect(useCreditAnalysisStore.getState().sideAppClientId).toBeNull();
  });

  it('keeps the user text shrinkable and the View button fixed, with the full email on hover', () => {
    useCreditAnalysisStore.setState({ sideAppClientId: 'app-a' });
    mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
    renderDashboard();
    const text = screen.getByTestId('side-apps-user-text-u1');
    expect(getComputedStyle(text).minWidth).toBe('0px');
    expect(screen.getByText('one@example.test')).toHaveAttribute('title', 'one@example.test');
    expect(getComputedStyle(screen.getByText('one@example.test')).textOverflow).toBe('ellipsis');
    expect(getComputedStyle(screen.getByTestId('side-apps-user-action-u1')).flexShrink).toBe('0');
  });

  describe('selected app in the URL', () => {
    it('opens the drill-down from the sideApp param', () => {
      mockSearch = { creditTab: 'side-apps', sideApp: 'app-a' };
      mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
      renderDashboard();
      expect(screen.getByTestId('side-apps-drilldown')).toBeInTheDocument();
      expect(mockUseSideAppUsers).toHaveBeenLastCalledWith('app-a', 30);
      expect(useCreditAnalysisStore.getState().sideAppClientId).toBe('app-a');
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('shows the plain board for an id that is not a loaded app', () => {
      mockSearch = { creditTab: 'side-apps', sideApp: 'nope' };
      renderDashboard();
      expect(screen.getByTestId('side-apps-table')).toBeInTheDocument();
      expect(screen.queryByTestId('side-apps-drilldown')).toBeNull();
      expect(mockUseSideAppUsers).toHaveBeenLastCalledWith(null, 30);
      expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('does not crash while the apps are loading', () => {
      mockSearch = { creditTab: 'side-apps', sideApp: 'app-a' };
      mockUseSideApps.mockReturnValue({ ...ready(undefined), isLoading: true });
      renderDashboard();
      expect(screen.getByTestId('side-apps-loading')).toBeInTheDocument();
    });

    it('ignores an invalid param', () => {
      mockSearch = { sideApp: 'bad id!' };
      renderDashboard();
      expect(screen.queryByTestId('side-apps-drilldown')).toBeNull();
    });

    it('pushes the param when an app row is clicked', () => {
      renderDashboard();
      fireEvent.click(screen.getByTestId('side-apps-row-app-a'));
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate.mock.calls[0][0]).toMatchObject({ to: '/admin', replace: false });
      expect(navigatedSearch(0)).toEqual({ tab: 'credit-analytics', creditTab: 'side-apps', sideApp: 'app-a' });
      expect(useCreditAnalysisStore.getState().sideAppClientId).toBe('app-a');
    });

    it('removes the param on Close and keeps the other params', () => {
      mockSearch = { creditTab: 'side-apps', sideApp: 'app-a' };
      mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
      renderDashboard();
      fireEvent.click(screen.getByTestId('side-apps-close-btn'));
      expect(mockNavigate.mock.calls[0][0]).toMatchObject({ replace: false });
      expect(navigatedSearch(0, { tab: 'credit-analytics', creditTab: 'side-apps', sideApp: 'app-a' })).toEqual({
        tab: 'credit-analytics',
        creditTab: 'side-apps',
        sideApp: undefined,
      });
      expect(useCreditAnalysisStore.getState().sideAppClientId).toBeNull();
    });

    it('writes a store selection into the URL once with replace (View usage)', () => {
      useCreditAnalysisStore.setState({ sideAppClientId: 'app-a' });
      mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
      const { rerender } = renderDashboard();
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate.mock.calls[0][0]).toMatchObject({ to: '/admin', replace: true });
      expect(navigatedSearch(0)).toEqual({ tab: 'credit-analytics', creditTab: 'side-apps', sideApp: 'app-a' });

      mockSearch = { creditTab: 'side-apps', sideApp: 'app-a' };
      rerender(
        <TestWrapper>
          <SideAppsDashboard />
        </TestWrapper>
      );
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('side-apps-drilldown')).toBeInTheDocument();
    });

    it('does not override an explicit URL value with the store', () => {
      useCreditAnalysisStore.setState({ sideAppClientId: 'other' });
      mockSearch = { creditTab: 'side-apps', sideApp: 'app-a' };
      mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
      renderDashboard();
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(mockUseSideAppUsers).toHaveBeenLastCalledWith('app-a', 30);
    });

    const rerenderDashboard = (rerender: ReturnType<typeof renderDashboard>['rerender']) =>
      rerender(
        <TestWrapper>
          <SideAppsDashboard />
        </TestWrapper>
      );

    it('opens a handed-over app that has no activity in the window and puts it in the URL', () => {
      useCreditAnalysisStore.setState({ sideAppClientId: 'quiet-app' });
      mockUseSideApps.mockReturnValue(ready({ ...response, apps: [] }));
      const { rerender } = renderDashboard();
      expect(navigatedSearch(0)).toEqual({ tab: 'credit-analytics', creditTab: 'side-apps', sideApp: 'quiet-app' });

      mockSearch = { creditTab: 'side-apps', sideApp: 'quiet-app' };
      rerenderDashboard(rerender);
      expect(screen.getByTestId('side-apps-drilldown')).toBeInTheDocument();
      expect(mockUseSideAppUsers).toHaveBeenLastCalledWith('quiet-app', 30);

      act(() => useCreditAnalysisStore.setState({ sideAppClientId: null }));
      expect(screen.getByTestId('side-apps-drilldown')).toBeInTheDocument();
    });

    it('keeps an open drill-down open when the window changes to one without activity for the app', () => {
      mockSearch = { creditTab: 'side-apps', sideApp: 'app-a' };
      mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
      const { rerender } = renderDashboard();
      expect(screen.getByTestId('side-apps-drilldown')).toBeInTheDocument();

      mockUseSideApps.mockReturnValue(ready({ ...response, apps: [] }));
      rerenderDashboard(rerender);
      expect(screen.getByTestId('side-apps-drilldown')).toBeInTheDocument();
      expect(mockUseSideAppUsers).toHaveBeenLastCalledWith('app-a', 30);
    });

    it('does not reopen a stale store selection after an unknown param leaves the URL', () => {
      useCreditAnalysisStore.setState({ sideAppClientId: 'app-a' });
      mockSearch = { creditTab: 'side-apps', sideApp: 'unknown-app' };
      mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
      const { rerender } = renderDashboard();
      expect(screen.queryByTestId('side-apps-drilldown')).toBeNull();

      mockSearch = { creditTab: 'side-apps' };
      rerenderDashboard(rerender);
      expect(screen.queryByTestId('side-apps-drilldown')).toBeNull();
      expect(useCreditAnalysisStore.getState().sideAppClientId).toBeNull();
    });

    it('closes the drill-down when the param disappears (browser back)', () => {
      mockSearch = { creditTab: 'side-apps', sideApp: 'app-a' };
      mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
      const { rerender } = renderDashboard();
      mockSearch = { creditTab: 'side-apps' };
      rerender(
        <TestWrapper>
          <SideAppsDashboard />
        </TestWrapper>
      );
      expect(screen.queryByTestId('side-apps-drilldown')).toBeNull();
      expect(useCreditAnalysisStore.getState().sideAppClientId).toBeNull();
      expect(mockNavigate).not.toHaveBeenCalled();
    });
  });

  it('exports both tables', () => {
    useCreditAnalysisStore.setState({ sideAppClientId: 'app-a' });
    mockUseSideAppUsers.mockReturnValue(ready(usersResponse));
    renderDashboard();
    fireEvent.click(screen.getByTestId('side-apps-export-btn'));
    expect(mockDownloadApps).toHaveBeenCalledWith(response);
    expect(mockDownloadUsers).toHaveBeenCalledWith(usersResponse);
  });
});
