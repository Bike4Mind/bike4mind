import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';

const mocks = vi.hoisted(() => ({ data: vi.fn() }));
vi.mock('@client/app/hooks/data/admin', () => ({ useAttackSimulationData: mocks.data }));

import ActiveDefenseTab from './ActiveDefenseTab';
import type { RequestScanRunner } from './scanRunners';
import { useUser } from '@client/app/contexts/UserContext';

const theme = extendTheme({ ...getThemeConfig() });
const runner = (overrides: Partial<RequestScanRunner> = {}): RequestScanRunner => ({
  kind: 'request',
  label: 'Run active defense probes',
  action: 'Run probes',
  pending: false,
  queued: false,
  cooldown: null,
  blockedReason: null,
  error: null,
  start: vi.fn(),
  ...overrides,
});
const renderTab = (scanRunner = runner()) => {
  render(
    <CssVarsProvider theme={theme}>
      <ActiveDefenseTab runner={scanRunner} />
    </CssVarsProvider>
  );
  return scanRunner;
};

const loaded = {
  runs: [{ runId: 'run-1', status: 'completed', trigger: 'manual', startedAt: '2026-11-02T09:00:00Z' }],
  findings: [
    { fingerprint: 'a', title: 'Open P0', severity: 'P0', status: 'new', details: '' },
    { fingerprint: 'b', title: 'Open P2', severity: 'P2', status: 'persisting', details: '' },
    { fingerprint: 'c', title: 'Closed P1', severity: 'P1', status: 'resolved', details: '' },
  ],
};
const query = (overrides: Record<string, unknown>) => ({
  data: undefined,
  isLoading: false,
  isFetching: false,
  error: null,
  refetch: vi.fn(),
  ...overrides,
});

type CurrentUser = ReturnType<typeof useUser.getState>['currentUser'];
const signIn = (user: { isAdmin: boolean; adminPermissions?: string[] }) =>
  useUser.setState({ currentUser: user as unknown as CurrentUser });

describe('ActiveDefenseTab loading', () => {
  beforeEach(() => {
    signIn({ isAdmin: true });
    mocks.data.mockReset();
  });

  it('shows skeleton tables and no findings count or last run on first load', () => {
    mocks.data.mockReturnValue(query({ isLoading: true, isFetching: true }));
    renderTab();
    expect(screen.getByRole('table', { name: 'Loading findings' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('table', { name: 'Probe run history' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('Active findings')).toBeInTheDocument();
    expect(screen.queryByText(/Active findings \(/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('active-defense-last-run')).not.toBeInTheDocument();
    expect(screen.queryByTestId('active-defense-updating')).not.toBeInTheDocument();
    expect(screen.getByTestId('active-defense-run-now-btn')).toBeInTheDocument();
  });

  it('shows the updating bar over existing runs while refetching', () => {
    mocks.data.mockReturnValue(query({ data: loaded, isFetching: true }));
    renderTab();
    expect(screen.getByTestId('active-defense-updating')).toHaveTextContent('Updating');
    expect(screen.getByRole('table', { name: 'Probe run history' })).not.toHaveAttribute('aria-busy');
  });
});

describe('ActiveDefenseTab header', () => {
  beforeEach(() => {
    signIn({ isAdmin: true });
    mocks.data.mockReset().mockReturnValue(query({ data: loaded }));
  });

  it('opens with the scan name, the open findings by priority and the last run in the exact UTC format', () => {
    renderTab();
    const header = screen.getByTestId('active-defense-header');
    expect(within(header).getByRole('heading', { name: 'Active defense' })).toBeInTheDocument();
    expect(screen.getByTestId('active-defense-findings-summary-P0')).toHaveTextContent('1 P0');
    expect(screen.getByTestId('active-defense-findings-summary-P2')).toHaveTextContent('1 P2');
    expect(screen.queryByTestId('active-defense-findings-summary-P1')).not.toBeInTheDocument();
    expect(screen.getByTestId('active-defense-last-run')).toHaveTextContent(/^Last run 2 Nov 2026, 09:00 UTC$/);
  });

  it('says so when no probe run exists yet', () => {
    mocks.data.mockReturnValue(query({ data: { runs: [], findings: [] } }));
    renderTab();
    expect(screen.getByTestId('active-defense-last-run')).toHaveTextContent('Not run yet');
    expect(screen.getByTestId('active-defense-findings-summary')).toHaveTextContent('No open findings');
  });

  it('gives each finding row the pill of its priority', () => {
    renderTab();
    expect(screen.getByTestId('active-defense-severity-a')).toHaveAttribute('data-tone', 'bad');
    expect(screen.getByTestId('active-defense-severity-c')).toHaveAttribute('data-tone', 'warn');
  });

  it('lets both tables fill their cards instead of sitting in a label column', () => {
    renderTab();
    for (const testId of ['active-defense-frame', 'active-defense-run-history-table-frame']) {
      const frame = screen.getByTestId(testId);
      const card = frame.closest('[data-testid="admin-section-card"]');
      expect(card).not.toBeNull();
      // The card's default body is a two-column definition list, whose first column is the label width.
      expect(card?.querySelector('dl')).toBeNull();
      expect(frame).toHaveAttribute('data-framed', 'false');
    }
  });
});

describe('ActiveDefenseTab run control', () => {
  beforeEach(() => {
    mocks.data.mockReset().mockReturnValue(query({ isLoading: true, isFetching: true }));
  });

  it('starts the probes through the runner it is given', () => {
    signIn({ isAdmin: true });
    const scanRunner = renderTab();
    const button = screen.getByTestId('active-defense-run-now-btn');
    expect(button).toHaveAccessibleName('Run active defense probes');
    expect(button).toHaveTextContent('Run probes');
    fireEvent.click(button);
    expect(scanRunner.start).toHaveBeenCalledOnce();
  });

  it('says when the probes are available again in place of the button during the cooldown', () => {
    signIn({ isAdmin: true });
    renderTab(runner({ cooldown: 'Available in 20 minutes' }));
    expect(screen.getByTestId('active-defense-run-now-cooldown')).toHaveTextContent('Available in 20 minutes');
    expect(screen.queryByTestId('active-defense-run-now-btn')).not.toBeInTheDocument();
  });

  it('disables Run probes for a support reader and names settings:manage', () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    renderTab();
    expect(screen.getByTestId('active-defense-run-now-btn')).toBeDisabled();
    expect(screen.getByTestId('admin-missing-permission-action')).toHaveAttribute(
      'aria-label',
      expect.stringContaining('settings:manage')
    );
  });

  it('enables Run probes for a delegate holding settings:manage', () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read', 'settings:manage'] });
    renderTab();
    expect(screen.getByTestId('active-defense-run-now-btn')).not.toBeDisabled();
  });
});
