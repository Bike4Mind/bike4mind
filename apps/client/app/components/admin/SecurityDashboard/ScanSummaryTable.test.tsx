import { CloudScanRequestProvider } from './CloudScanRequest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { toast } from 'sonner';
import type {
  AttackSimulationData,
  IssueFilingRun,
  IssueFilingStatus,
  SecurityDashboardOverview,
  SecurityDashboardProwlerSnapshot,
  SecurityScanSchedules,
} from '@client/app/hooks/data/admin';

const mocks = vi.hoisted(() => ({
  overview: vi.fn(),
  schedules: vi.fn(),
  prowler: vi.fn(),
  attack: vi.fn(),
  filing: vi.fn(),
  runCloud: { mutate: vi.fn(), isPending: false },
  runProbes: { mutate: vi.fn(), isPending: false },
  currentUser: { isAdmin: true } as Record<string, unknown>,
  routes: [] as { path: string }[],
  navigate: vi.fn(),
}));
vi.mock('@client/app/hooks/data/admin', () => ({
  SECURITY_DASHBOARD_CLOUD_QUERY_KEY: ['admin', 'security-dashboard', 'cloud'],
  useSecurityDashboardCloud: () => ({
    data: {
      checkedAt: mocks.overview().data?.checks.find((check: { id: string }) => check.id === 'cloud')?.lastCheckedAt,
    },
    isLoading: false,
  }),
  useSecurityDashboardOverview: mocks.overview,
  useSecurityScanSchedules: mocks.schedules,
  useSecurityDashboardProwler: mocks.prowler,
  useAttackSimulationData: mocks.attack,
  useIssueFilingStatus: mocks.filing,
  useRunCloudSecurityScan: () => mocks.runCloud,
  useRunAttackSimulation: () => mocks.runProbes,
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: mocks.currentUser }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@client/app/premium-generated/premiumRoutes.generated', () => ({ premiumRoutes: mocks.routes }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }));

import { ScanSummaryTable } from './ScanSummaryTable';
import { useScanRunners } from './scanRunners';
import { SCAN_STALE_AFTER_MS } from './scanTimes';
import type { SecurityScan } from '../securityDashboardSearch';

const theme = extendTheme({ ...getThemeConfig() });
const NOW = new Date('2026-11-02T12:00:00.000Z');

const overview: SecurityDashboardOverview = {
  overallScore: 80,
  totalChecks: 2,
  passedChecks: 1,
  lastUpdated: '2026-11-02T10:00:00.000Z',
  nextScanInMinutes: null,
  checks: [
    {
      id: 'web',
      label: 'Website',
      status: 'warning',
      enabled: true,
      score: 70,
      summary: '',
      severityCounts: { critical: 0, high: 2, medium: 5, low: 0 },
      lastCheckedAt: '2026-11-01T12:00:00.000Z',
    },
    {
      id: 'cloud',
      label: 'Cloud',
      status: 'disabled',
      enabled: false,
      score: null,
      summary: '',
      severityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
      lastCheckedAt: null,
    },
  ],
};

const schedules: SecurityScanSchedules = {
  web: { enabled: true, dayOfWeek: 0, timeOfDay: '02:00', nextRunAt: '2026-11-05T12:00:00.000Z' },
  cloud: { enabled: false, dayOfWeek: 0, timeOfDay: '02:00', nextRunAt: null },
};

const prowler: SecurityDashboardProwlerSnapshot = {
  stage: 'test',
  scanType: 'cloud-prowler',
  targetUrl: 'https://example.com',
  status: 'pass',
  score: 100,
  summary: '',
  findings: [],
  checkedAt: '2026-10-30T12:00:00.000Z',
};

const attack = {
  stage: 'test',
  runs: [{ runId: 'run-1', status: 'completed', startedAt: '2026-11-02T09:00:00.000Z' }],
  findings: [
    { fingerprint: 'a', severity: 'P1', status: 'new' },
    { fingerprint: 'b', severity: 'P2', status: 'resolved' },
  ],
} as unknown as AttackSimulationData;

const filingRun = (overrides: Partial<IssueFilingRun>): IssueFilingRun => ({
  scanSource: 'web-owasp',
  status: 'completed',
  dryRun: false,
  findingCount: 3,
  startedAt: '2026-11-01T12:05:00.000Z',
  ...overrides,
});

const filing: IssueFilingStatus = {
  stage: 'test',
  enabled: true,
  dryRun: false,
  severityThreshold: 'high',
  maxIssuesPerScan: 20,
  github: { connected: true, repo: 'acme/tracker', check: { ok: true } },
  recentRuns: [],
  latestRunPerSource: [
    filingRun({
      counts: { created: 2, updated: 0, reopened: 0, closed: 1, suppressed: 0, belowThreshold: 0, overCap: 0 },
    }),
    filingRun({ scanSource: 'cloud', status: 'skipped', reason: 'disabled' }),
  ],
};

// The Scans view owns the runners and hands them to the table, so the harness does the same.
const Harness = ({ activeScan, onSelect }: { activeScan: SecurityScan; onSelect: (scan: SecurityScan) => void }) => (
  <ScanSummaryTable activeScan={activeScan} onSelect={onSelect} runners={useScanRunners()} />
);

const renderTable = (onSelect = vi.fn(), activeScan: SecurityScan = 'web') => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CloudScanRequestProvider>
        <CssVarsProvider theme={theme}>
          <Harness activeScan={activeScan} onSelect={onSelect} />
        </CssVarsProvider>
      </CloudScanRequestProvider>
    </QueryClientProvider>
  );
  return onSelect;
};

describe('ScanSummaryTable', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    mocks.overview.mockReturnValue({ data: overview, isError: false, refetch: vi.fn() });
    mocks.schedules.mockReturnValue({ data: schedules, refetch: vi.fn() });
    mocks.prowler.mockReturnValue({ data: prowler, isLoading: false, isError: false, refetch: vi.fn() });
    mocks.attack.mockReturnValue({ data: attack, isLoading: false, isError: false, refetch: vi.fn() });
    mocks.filing.mockReturnValue({ data: filing, isError: false, refetch: vi.fn() });
    for (const runner of [mocks.runCloud, mocks.runProbes]) {
      runner.mutate.mockReset();
      runner.isPending = false;
    }
    mocks.currentUser = { isAdmin: true };
    mocks.routes.splice(0, mocks.routes.length, { path: '/admin/ext/issue-filing' });
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.error).mockReset();
  });

  it('lists one row per scan type with its findings and next run, and no status column', () => {
    renderTable();
    const row = (id: string) => screen.getByTestId(`security-scans-summary-${id}-row`);
    expect(row('web')).toHaveTextContent('Website');
    expect(screen.queryByRole('columnheader', { name: 'Status' })).not.toBeInTheDocument();
    expect(screen.getByTestId('security-scans-summary-web-findings-high')).toHaveTextContent('2 high');
    expect(screen.getByTestId('security-scans-summary-web-next')).toHaveTextContent('Scheduled in 3 days');

    expect(screen.getByTestId('security-scans-summary-cloud-status')).toHaveTextContent('Not run');
    expect(screen.queryByTestId('security-scans-summary-cloud-next')).not.toBeInTheDocument();

    expect(screen.getByTestId('security-scans-summary-prowler-findings')).toHaveTextContent(/^None$/);
    expect(screen.getByTestId('security-scans-summary-prowler-next')).toHaveTextContent('Scheduled in 7 days');

    expect(screen.getByTestId('security-scans-summary-active-defense-findings')).toHaveTextContent(/^1 P1$/);
  });

  it('gives each severity with findings its own pill and tone, and none to a zero count', () => {
    const counted = { ...overview.checks[0], severityCounts: { critical: 1, high: 16, medium: 4, low: 9 } };
    mocks.overview.mockReturnValue({
      data: { ...overview, checks: [counted, overview.checks[1]] },
      isError: false,
      refetch: vi.fn(),
    });
    renderTable();
    const pill = (scan: string, level: string) =>
      screen.getByTestId(`security-scans-summary-${scan}-findings-${level}`);
    expect(pill('web', 'critical')).toHaveTextContent('1 critical');
    expect(pill('web', 'critical')).toHaveAttribute('data-tone', 'bad');
    expect(pill('web', 'high')).toHaveTextContent('16 high');
    expect(pill('web', 'high')).toHaveAttribute('data-tone', 'warn');
    expect(pill('web', 'medium')).toHaveAttribute('data-tone', 'info');
    expect(pill('web', 'low')).toHaveAttribute('data-tone', 'neutral');
    expect(pill('active-defense', 'P1')).toHaveAttribute('data-tone', 'warn');
    expect(screen.queryByTestId('security-scans-summary-active-defense-findings-P0')).not.toBeInTheDocument();
  });

  it('keeps what the findings cannot say: disabled, running and a failed run', () => {
    const disabled = { ...overview.checks[1], lastCheckedAt: '2026-11-01T12:00:00.000Z' };
    mocks.overview.mockReturnValue({
      data: { ...overview, checks: [overview.checks[0], disabled] },
      isError: false,
      refetch: vi.fn(),
    });
    mocks.attack.mockReturnValue({
      data: { ...attack, runs: [{ runId: 'run-2', status: 'failed', startedAt: '2026-11-02T11:00:00.000Z' }] },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    renderTable();
    expect(screen.getByTestId('security-scans-summary-cloud-status')).toHaveTextContent('Disabled');
    const runState = screen.getByTestId('security-scans-summary-active-defense-run-state');
    expect(runState).toHaveTextContent('Run failed');
    expect(runState).toHaveAttribute('data-tone', 'bad');
    expect(screen.queryByTestId('security-scans-summary-web-run-state')).not.toBeInTheDocument();
  });

  it('marks a run in flight beside its last run', () => {
    mocks.attack.mockReturnValue({
      data: { ...attack, runs: [{ runId: 'run-2', status: 'running', startedAt: '2026-11-02T11:58:00.000Z' }] },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    renderTable();
    const runState = screen.getByTestId('security-scans-summary-active-defense-run-state');
    expect(runState).toHaveTextContent('Running');
    expect(runState).toHaveAttribute('data-tone', 'info');
  });

  describe('stale marker', () => {
    const lastRun = (ageMs: number) => {
      mocks.prowler.mockReturnValue({
        data: { ...prowler, checkedAt: new Date(NOW.getTime() - ageMs).toISOString() },
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      });
      renderTable();
    };

    it('marks a last run older than the threshold in the warn tone', () => {
      lastRun(SCAN_STALE_AFTER_MS + 60_000);
      const chip = screen.getByTestId('security-scans-summary-prowler-stale');
      expect(chip).toHaveTextContent('Stale');
      expect(chip).toHaveAttribute('data-tone', 'warn');
      expect(screen.queryByTestId('security-scans-summary-web-stale')).not.toBeInTheDocument();
    });

    it('leaves a last run exactly at the threshold unmarked', () => {
      lastRun(SCAN_STALE_AFTER_MS);
      expect(screen.queryByTestId('security-scans-summary-prowler-stale')).not.toBeInTheDocument();
    });

    it('does not mark a scan that never ran', () => {
      renderTable();
      expect(screen.queryByTestId('security-scans-summary-cloud-stale')).not.toBeInTheDocument();
    });
  });

  it('selects the scan whose row is clicked or activated from the keyboard', () => {
    const onSelect = renderTable();
    fireEvent.click(screen.getByTestId('security-scans-summary-prowler-row'));
    expect(onSelect).toHaveBeenLastCalledWith('prowler');
    fireEvent.keyDown(screen.getByTestId('security-scans-summary-cloud-row'), { key: 'Enter' });
    expect(onSelect).toHaveBeenLastCalledWith('cloud');
  });

  it('marks the row of the open scan and no other', () => {
    renderTable(vi.fn(), 'prowler');
    expect(screen.getByTestId('security-scans-summary-prowler-row')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('security-scans-summary-web-row')).not.toHaveAttribute('aria-current');
  });

  it('marks a scan whose data failed to load as unavailable rather than failing', () => {
    mocks.overview.mockReturnValue({ data: undefined, isError: true, refetch: vi.fn() });
    renderTable();
    expect(screen.getByTestId('security-scans-summary-web-status')).toHaveTextContent('Unavailable');
  });

  it('says the schedule is unavailable, rather than showing none, when the schedules failed to load', () => {
    mocks.schedules.mockReturnValue({ data: undefined, isError: true, refetch: vi.fn() });
    renderTable();
    for (const id of ['web', 'cloud']) {
      expect(screen.getByTestId(`security-scans-summary-${id}-next`)).toHaveTextContent('Schedule unavailable');
    }
    expect(screen.getByTestId('security-scans-summary-prowler-next')).toHaveTextContent('Scheduled in 7 days');
  });

  it('skeletons the web and cloud next run, and hides the updating bar, until the schedules arrive', () => {
    mocks.schedules.mockReturnValue({ data: undefined, isError: false, isFetching: true, refetch: vi.fn() });
    renderTable();
    for (const id of ['web', 'cloud']) {
      expect(screen.queryByTestId(`security-scans-summary-${id}-next`)).not.toBeInTheDocument();
    }
    expect(screen.getByTestId('security-scans-summary-web-run-link')).toBeInTheDocument();
    expect(screen.getByTestId('security-scans-summary-cloud-run-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('security-scans-summary-updating')).not.toBeInTheDocument();
  });

  it('skeletons the last run and findings cells of a row that is still loading', () => {
    mocks.overview.mockReturnValue({ data: undefined, isError: false, isFetching: true, refetch: vi.fn() });
    renderTable();
    const row = screen.getByTestId('security-scans-summary-web-row');
    expect(row).not.toHaveTextContent('\u2014');
    expect(screen.queryByTestId('security-scans-summary-web-findings')).not.toBeInTheDocument();
    expect(screen.queryByTestId('security-scans-summary-web-status')).not.toBeInTheDocument();
    expect(screen.queryByTestId('security-scans-summary-updating')).not.toBeInTheDocument();
  });

  describe('Filed column', () => {
    const issues = (id: string) => screen.getByTestId(`security-scans-summary-${id}-issues`);

    it("shows the outcome of each scan's latest filing run in words, under a Filed heading", () => {
      renderTable();
      expect(screen.getByRole('columnheader', { name: 'Filed' })).toBeInTheDocument();
      expect(screen.queryByRole('columnheader', { name: 'Issues' })).not.toBeInTheDocument();
      expect(issues('web')).toHaveTextContent('2 created, 1 closed');
      expect(issues('cloud')).toHaveTextContent('Not filed, filing is off');
    });

    it('gives Prowler the cloud run, since both scans file under the cloud source', () => {
      renderTable();
      expect(issues('prowler')).toHaveTextContent('Not filed, filing is off');
    });

    it('counts what is not filed while filing is off, from findings at or above the threshold', () => {
      mocks.filing.mockReturnValue({ data: { ...filing, enabled: false }, isError: false, refetch: vi.fn() });
      renderTable();
      // Website reports 2 high; active defense has 1 open P1, which publishes as high.
      expect(issues('web')).toHaveTextContent(/^2 not filed, filing is off$/);
      expect(issues('active-defense')).toHaveTextContent(/^1 not filed, filing is off$/);
      // Prowler has nothing at the threshold, so its latest run's outcome stays.
      expect(issues('prowler')).toHaveTextContent('Not filed, filing is off');
      expect(screen.getByTestId('security-issue-filing-status')).toHaveTextContent(
        "Issue filing is off. 3 findings at high or above aren't being filed."
      );
    });

    it('counts only critical findings for a critical threshold', () => {
      mocks.filing.mockReturnValue({
        data: { ...filing, enabled: false, severityThreshold: 'critical' },
        isError: false,
        refetch: vi.fn(),
      });
      renderTable();
      expect(issues('web')).toHaveTextContent('2 created, 1 closed');
      expect(issues('active-defense')).toHaveTextContent(/^Never filed$/);
      const line = screen.getByTestId('security-issue-filing-status');
      expect(line).toHaveTextContent('Issue filing is off.');
      expect(line).not.toHaveTextContent('being filed');
    });

    it('shows the filing status line above the table', () => {
      renderTable();
      expect(screen.getByTestId('security-issue-filing-status')).toHaveAttribute('data-state', 'on');
      expect(mocks.filing).toHaveBeenCalledWith(true);
    });

    it('leaves out the column and the status line, and asks for no status, without the Issue filing page', () => {
      mocks.routes.splice(0, mocks.routes.length, { path: '/admin/ext/other' });
      mocks.filing.mockClear();
      renderTable();
      expect(mocks.filing).toHaveBeenCalled();
      expect(mocks.filing.mock.calls.every(([enabled]) => enabled === false)).toBe(true);
      expect(screen.queryByTestId('security-scans-summary-web-issues')).not.toBeInTheDocument();
      expect(screen.queryByRole('columnheader', { name: 'Filed' })).not.toBeInTheDocument();
      expect(screen.queryByTestId('security-issue-filing-status')).not.toBeInTheDocument();
      expect(screen.getByTestId('security-scans-summary-web-findings-high')).toHaveTextContent('2 high');
    });

    it('says unavailable when the filing status endpoint is not deployed', () => {
      mocks.filing.mockReturnValue({ data: null, isError: false, refetch: vi.fn() });
      renderTable();
      expect(issues('web')).toHaveTextContent('Unavailable');
      expect(screen.queryByTestId('security-issue-filing-status')).not.toBeInTheDocument();
    });

    it('says never filed, not a bare dash, for a scan with no filing run', () => {
      renderTable();
      expect(issues('active-defense')).toHaveTextContent(/^Never filed$/);
    });

    it('says never filed in every row when no filing run exists yet', () => {
      mocks.filing.mockReturnValue({ data: { ...filing, latestRunPerSource: [] }, isError: false, refetch: vi.fn() });
      renderTable();
      for (const id of ['web', 'cloud', 'prowler', 'active-defense']) {
        expect(issues(id)).toHaveTextContent(/^Never filed$/);
      }
    });

    it('says unavailable when the filing status failed to load', () => {
      mocks.filing.mockReturnValue({ data: undefined, isError: true, refetch: vi.fn() });
      renderTable();
      expect(issues('web')).toHaveTextContent('Unavailable');
    });

    it('skeletons the cell while the filing status loads', () => {
      mocks.filing.mockReturnValue({ data: undefined, isError: false, isFetching: true, refetch: vi.fn() });
      renderTable();
      expect(screen.queryByTestId('security-scans-summary-web-issues')).not.toBeInTheDocument();
      expect(screen.getByTestId('security-scans-summary-web-findings-high')).toHaveTextContent('2 high');
    });
  });

  describe('run control', () => {
    const runButton = (id: string) => screen.getByTestId(`security-scans-summary-${id}-run-btn`);
    const runLink = (id: string) => screen.getByTestId(`security-scans-summary-${id}-run-link`);

    it('gives the scans started here a visible Run button named for its scan', () => {
      renderTable();
      expect(runButton('cloud')).toHaveAccessibleName('Run cloud baseline scan');
      expect(runButton('active-defense')).toHaveAccessibleName('Run active defense probes');
      for (const id of ['cloud', 'active-defense']) {
        expect(runButton(id)).toHaveTextContent('Run');
        expect(runButton(id).closest('[data-row-actions]')).toBeNull();
      }
    });

    it('links the website scan to the workflow page it starts from, in a new tab', () => {
      const onSelect = renderTable();
      const link = runLink('web');
      expect(link.tagName).toBe('A');
      expect(link).toHaveTextContent('Start on GitHub');
      expect(link).toHaveAccessibleName('Start the website scan on GitHub (opens in a new tab)');
      expect(link).toHaveAttribute(
        'href',
        'https://github.com/Bike4Mind/bike4mind/actions/workflows/website-owasp-zap.yml'
      );
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(screen.queryByTestId('security-scans-summary-web-run-btn')).not.toBeInTheDocument();

      fireEvent.click(link);
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('shows the Prowler scan as running weekly, with no button and no link', () => {
      renderTable();
      expect(screen.getByTestId('security-scans-summary-prowler-run-schedule')).toHaveTextContent(/^Runs weekly$/);
      expect(screen.getByTestId('security-scans-summary-prowler-next')).toHaveAttribute(
        'datetime',
        '2026-11-09T03:43:00.000Z'
      );
      expect(screen.queryByTestId('security-scans-summary-prowler-run-link')).not.toBeInTheDocument();
      expect(screen.queryByTestId('security-scans-summary-prowler-run-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('security-scans-summary-prowler-run-cooldown')).not.toBeInTheDocument();
    });

    it('keeps the workflow link open to an admin without settings:manage and during a cooldown', () => {
      mocks.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
      const recent = { ...overview.checks[0], lastCheckedAt: '2026-11-02T11:00:00.000Z' };
      mocks.overview.mockReturnValue({
        data: { ...overview, checks: [recent, overview.checks[1]] },
        isError: false,
        refetch: vi.fn(),
      });
      renderTable();
      expect(runLink('web')).not.toHaveAttribute('aria-disabled', 'true');
      expect(screen.queryByTestId('security-scans-summary-web-run-cooldown')).not.toBeInTheDocument();
    });

    it.each([
      ['cloud', mocks.runCloud, 'Cloud baseline scan queued. Results appear here when it finishes.'],
      ['active-defense', mocks.runProbes, 'Active defense probes started.'],
    ] as const)('starts the %s scan with its own request without selecting the row', (id, runner, message) => {
      const onSelect = renderTable();
      fireEvent.click(runButton(id));

      expect(runner.mutate).toHaveBeenCalledTimes(1);
      expect(onSelect).not.toHaveBeenCalled();
      act(() => {
        if (id === 'cloud') runner.mutate.mock.calls[0][1].onSuccess({ canRun: true, queued: true });
        else runner.mutate.mock.calls[0][1].onSuccess();
      });
      expect(toast.success).toHaveBeenCalledWith(message);
    });

    it.each([
      ['cloud', mocks.runCloud, 'Cloud baseline scan could not be started: Scan already running'],
      ['active-defense', mocks.runProbes, 'Active defense probes could not be started: Scan already running'],
    ] as const)("keeps a failed %s start under the table with the server's message", (id, runner, message) => {
      renderTable();
      expect(screen.queryByTestId(`security-scans-summary-${id}-start-error`)).not.toBeInTheDocument();
      fireEvent.click(runButton(id));
      act(() => {
        runner.mutate.mock.calls[0][1].onError({ response: { data: { error: 'Scan already running' } } });
      });

      expect(toast.error).toHaveBeenCalledWith(message);
      const alert = screen.getByTestId(`security-scans-summary-${id}-start-error`);
      expect(alert).toHaveTextContent(message);
      expect(alert).toHaveAttribute('role', 'alert');
    });

    it('clears a failed start on the next attempt', () => {
      renderTable();
      fireEvent.click(runButton('active-defense'));
      act(() => {
        mocks.runProbes.mutate.mock.calls[0][1].onError(new Error('Network Error'));
      });
      expect(screen.getByTestId('security-scans-summary-active-defense-start-error')).toHaveTextContent(
        'Active defense probes could not be started: Network Error'
      );

      fireEvent.click(runButton('active-defense'));
      expect(screen.queryByTestId('security-scans-summary-active-defense-start-error')).not.toBeInTheDocument();
    });

    it('says when the scan is available again in place of the button during the cooldown', () => {
      const recent = { ...overview.checks[1], status: 'pass' as const, lastCheckedAt: '2026-11-02T10:00:00.000Z' };
      mocks.overview.mockReturnValue({
        data: { ...overview, checks: [overview.checks[0], recent] },
        isError: false,
        refetch: vi.fn(),
      });
      renderTable();

      expect(screen.getByTestId('security-scans-summary-cloud-run-cooldown')).toHaveTextContent(
        /^Available in 22 hours$/
      );
      expect(screen.queryByTestId('security-scans-summary-cloud-run-btn')).not.toBeInTheDocument();
      expect(runButton('active-defense')).not.toBeDisabled();
    });

    it('uses the 30 minute active defense cooldown from the last finished run', () => {
      mocks.attack.mockReturnValue({
        data: {
          ...attack,
          runs: [
            { runId: 'run-2', status: 'running', startedAt: '2026-11-02T11:58:00.000Z' },
            {
              runId: 'run-1',
              status: 'completed',
              startedAt: '2026-11-02T11:40:00.000Z',
              finishedAt: '2026-11-02T11:50:00.000Z',
            },
          ],
        },
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      });
      renderTable();

      expect(screen.getByTestId('security-scans-summary-active-defense-run-cooldown')).toHaveTextContent(
        /^Available in 20 minutes$/
      );
    });

    it('waits for the last run before allowing a start, without selecting the row', () => {
      mocks.attack.mockReturnValue({ data: undefined, isLoading: true, isError: false, refetch: vi.fn() });
      const onSelect = renderTable();

      expect(runButton('active-defense')).toBeDisabled();
      const blocked = within(screen.getByTestId('security-scans-summary-active-defense-row')).getByTestId(
        'admin-missing-permission-action'
      );
      expect(blocked).toHaveAttribute('aria-label', 'Available once the last run has loaded');
      fireEvent.click(blocked);
      expect(mocks.runProbes.mutate).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('disables the button while its scan is starting', () => {
      mocks.runProbes.isPending = true;
      renderTable();
      expect(runButton('active-defense')).toBeDisabled();
      expect(runButton('cloud')).not.toBeDisabled();
    });

    it('disables every Run button for an admin without settings:manage', () => {
      mocks.currentUser = { isAdmin: false, adminPermissions: ['support:read'] };
      renderTable();
      for (const id of ['cloud', 'active-defense']) {
        expect(runButton(id)).toBeDisabled();
      }
    });
  });

  it('shows an updating bar above the table while loaded data refetches', () => {
    mocks.attack.mockReturnValue({
      data: attack,
      isLoading: false,
      isError: false,
      isFetching: true,
      refetch: vi.fn(),
    });
    renderTable();
    expect(screen.getByTestId('security-scans-summary-updating')).toHaveTextContent('Updating');
    expect(screen.getByTestId('security-scans-summary-web-findings-high')).toHaveTextContent('2 high');
  });
});
