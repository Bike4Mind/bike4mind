import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError } from 'axios';
import { getThemeConfig } from '@client/app/utils/themes';
import type { SecurityScan } from './securityDashboardSearch';

vi.mock('@tanstack/react-router', async () => (await import('./__tests__/fakeAdminRouter')).fakeRouterModule);
vi.mock('@client/app/components/help/ContextHelpButton', () => ({ default: () => null }));
const mocks = vi.hoisted(() => ({
  query: {
    data: undefined as unknown,
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null as unknown,
    refetch: vi.fn(),
  },
}));
vi.mock('@client/app/hooks/data/admin', () => {
  const query = mocks.query;
  const mutation = { mutate: vi.fn(), isPending: false };
  return {
    SECURITY_DASHBOARD_CLOUD_QUERY_KEY: ['admin', 'security-dashboard', 'cloud'],
    SECURITY_DASHBOARD_PROWLER_QUERY_KEY: ['admin', 'security-dashboard', 'cloud-prowler'],
    useSecurityDashboardWeb: () => query,
    useSecurityDashboardCloud: () => query,
    useRunCloudSecurityScan: () => mutation,
    useSecurityDashboardProwler: () => query,
    // The probes' run control waits for the last run before it enables, so it answers as loaded.
    useAttackSimulationData: () => ({ data: { runs: [], findings: [] }, isError: false }),
    useRunAttackSimulation: () => mutation,
    useSecurityScanSchedule: () => ({ data: undefined }),
    useUpdateSecurityScanSchedule: () => mutation,
  };
});
vi.mock('./SecurityDashboard/IncidentView', () => ({
  IncidentView: () => <div data-testid="incident-view-stub" />,
}));
vi.mock('./SecurityDashboard/WafTrafficOverview', () => ({
  WafTrafficOverview: ({ isActive }: { isActive?: boolean }) => (
    <div data-testid="waf-overview-stub" data-active={String(isActive)} />
  ),
}));
vi.mock('./SecurityDashboard/AbuseControlsView', () => ({
  AbuseControlsView: () => <div data-testid="abuse-controls-view-stub" />,
}));
vi.mock('./SecurityDashboard/ActiveDefenseTab', () => ({ default: () => <div data-testid="active-defense-stub" /> }));
vi.mock('./SecurityDashboard/ScanSummaryTable', () => ({
  ScanSummaryTable: ({
    activeScan,
    onSelect,
    runners,
  }: {
    activeScan: SecurityScan;
    onSelect: (scan: SecurityScan) => void;
    runners: Record<SecurityScan, { label: string }>;
  }) => (
    <div data-testid="scan-summary-stub" data-active={activeScan} data-runner={runners[activeScan].label}>
      <button type="button" data-testid="scan-summary-stub-web" onClick={() => onSelect('web')} />
      <button type="button" data-testid="scan-summary-stub-cloud" onClick={() => onSelect('cloud')} />
    </div>
  ),
}));

import { useUser } from '@client/app/contexts/UserContext';
import { fakeAdminRouter } from './__tests__/fakeAdminRouter';
import SecurityDashboard from './SecurityDashboard';

type CurrentUser = ReturnType<typeof useUser.getState>['currentUser'];
const signIn = (user: { isAdmin: boolean; adminPermissions?: string[] }) =>
  useUser.setState({ currentUser: user as unknown as CurrentUser });

const theme = extendTheme({ ...getThemeConfig() });
// More than a day after the scans in these fixtures, so no run control is in its cooldown.
const NOW = new Date('2026-11-04T12:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={theme}>
        <SecurityDashboard />
      </CssVarsProvider>
    </QueryClientProvider>
  );

describe('SecurityDashboard views', () => {
  beforeEach(() => {
    Object.assign(mocks.query, { data: undefined, isLoading: false, isFetching: false, isError: false, error: null });
    mocks.query.refetch.mockClear();
    fakeAdminRouter.reset({ tab: 'security-dashboard' });
    signIn({ isAdmin: true });
  });

  it('opens the incident view on a bare tab link', () => {
    renderPage();
    expect(screen.getByTestId('admin-page-header')).toHaveTextContent('Security');
    expect(screen.getByTestId('security-dashboard-views-incident-btn')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('incident-view-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('waf-overview-stub')).not.toBeInTheDocument();
  });

  it('keeps the selected view in the URL and mounts the firewall only while it is open', () => {
    renderPage();
    fireEvent.click(screen.getByTestId('security-dashboard-views-firewall-btn'));

    expect(fakeAdminRouter.search).toMatchObject({ tab: 'security-dashboard', securityView: 'firewall' });
    expect(screen.getByTestId('waf-overview-stub')).toHaveAttribute('data-active', 'true');
    expect(screen.queryByTestId('incident-view-stub')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('security-dashboard-views-incident-btn'));
    expect(fakeAdminRouter.search).not.toHaveProperty('securityView');
    expect(screen.queryByTestId('waf-overview-stub')).not.toBeInTheDocument();
  });

  it('opens the abuse controls view from the view tabs and from the URL', () => {
    renderPage();
    fireEvent.click(screen.getByTestId('security-dashboard-views-abuse-controls-btn'));
    expect(fakeAdminRouter.search).toMatchObject({ tab: 'security-dashboard', securityView: 'abuse-controls' });
    expect(screen.getByTestId('abuse-controls-view-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('incident-view-stub')).not.toBeInTheDocument();
  });

  it('orders the Scans view: scans table, then the panel of the selected scan, with no second selector', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans' });
    renderPage();

    const children = Array.from(screen.getByTestId('security-scans-view').children);
    expect(children).toEqual([screen.getByTestId('scan-summary-stub'), screen.getByTestId('security-scans-web-panel')]);
    expect(screen.queryByTestId('security-scans-panel-tabs')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Website scan' })).toBe(screen.getByTestId('security-scans-web-panel'));
  });

  it('hands the summary table the same run controls the panels use', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: 'cloud' });
    mocks.query.data = { status: 'pass', score: 90, findings: [], checkedAt: '2026-11-02T10:00:00.000Z' };
    renderPage();
    expect(screen.getByTestId('scan-summary-stub')).toHaveAttribute('data-runner', 'Run cloud baseline scan');
    expect(screen.getByTestId('cloud-security-run-scan-btn')).toHaveAccessibleName('Run cloud baseline scan');
  });

  it('opens Admin settings on the Security section from the header', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: 'prowler' });
    renderPage();

    const button = screen.getByTestId('security-dashboard-settings-btn');
    expect(button).toHaveTextContent('Security settings');
    fireEvent.click(button);

    expect(fakeAdminRouter.navigate).toHaveBeenCalledWith(expect.objectContaining({ to: '/admin' }));
    expect(fakeAdminRouter.navigate.mock.lastCall?.[0]).not.toHaveProperty('replace');
    expect(fakeAdminRouter.search).toEqual({ tab: 'admin-settings', section: 'security' });
  });

  it('opens the scan panel a link names', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: 'active-defense' });
    renderPage();
    expect(screen.getByTestId('scan-summary-stub')).toHaveAttribute('data-active', 'active-defense');
    expect(screen.getByTestId('security-scans-active-defense-panel')).toContainElement(
      screen.getByTestId('active-defense-stub')
    );
  });

  it('switches the scan panel from the summary table and keeps the scan in the URL', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans' });
    renderPage();
    expect(screen.getByTestId('security-scans-web-panel')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('scan-summary-stub-cloud'));
    expect(fakeAdminRouter.search).toMatchObject({ securityView: 'scans', securityScan: 'cloud' });
    expect(screen.getByTestId('scan-summary-stub')).toHaveAttribute('data-active', 'cloud');
    expect(screen.getByTestId('security-scans-cloud-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('security-scans-web-panel')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('scan-summary-stub-web'));
    expect(fakeAdminRouter.search).not.toHaveProperty('securityScan');
    expect(screen.getByTestId('security-scans-web-panel')).toBeInTheDocument();
  });

  it('drops the scan panel when leaving the Scans view', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: 'prowler' });
    renderPage();
    fireEvent.click(screen.getByTestId('security-dashboard-views-incident-btn'));
    expect(fakeAdminRouter.search).toEqual({ tab: 'security-dashboard' });
  });

  it('falls back to the incident view for an unknown view', () => {
    act(() => fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'overview' }));
    renderPage();
    expect(screen.getByTestId('incident-view-stub')).toBeInTheDocument();
  });

  it('shows an error with retry, not the empty message, when the website scan fails to load', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans' });
    mocks.query.isError = true;
    renderPage();
    expect(screen.getByTestId('admin-error-state')).toHaveTextContent('Could not load the website security scan.');
    expect(screen.queryByText('No website scan recorded yet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(mocks.query.refetch).toHaveBeenCalled();
  });

  it('shows the empty message when no website scan has been recorded', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans' });
    mocks.query.isError = true;
    mocks.query.error = new AxiosError('Not found', undefined, undefined, undefined, {
      status: 404,
    } as AxiosError['response']);
    renderPage();
    expect(screen.getByText('No website scan recorded yet')).toBeInTheDocument();
    expect(screen.queryByTestId('admin-error-state')).not.toBeInTheDocument();
  });

  it('shows the empty message when the website scan loaded with no data', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans' });
    renderPage();
    expect(screen.getByText('No website scan recorded yet')).toBeInTheDocument();
    expect(screen.queryByTestId('admin-error-state')).not.toBeInTheDocument();
  });

  it('shows an error, not the empty message, when the Prowler audit fails to load', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: 'prowler' });
    mocks.query.isError = true;
    renderPage();
    expect(screen.getByTestId('admin-error-state')).toHaveTextContent('Could not load the Prowler audit.');
    expect(screen.queryByText('No Prowler audit recorded yet')).not.toBeInTheDocument();
  });

  it.each([
    ['web', 'Loading website scan'],
    ['cloud', 'Loading cloud baseline'],
    ['prowler', 'Loading Prowler audit'],
  ] as const)('shows a labelled loading state on first load of the %s scan', (scan, label) => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: scan });
    mocks.query.isLoading = true;
    mocks.query.isFetching = true;
    renderPage();
    expect(screen.getByTestId(`security-scans-${scan}-loading`)).toHaveTextContent(label);
    expect(screen.queryByTestId(`security-scans-${scan}-updating`)).not.toBeInTheDocument();
  });

  it.each([
    ['web', { status: 'pass', findings: [], checkedAt: '2026-11-02T10:00:00.000Z' }],
    ['cloud', { status: 'pass', findings: [], checkedAt: '2026-11-02T10:00:00.000Z' }],
    ['prowler', { status: 'pass', findings: [], checkedAt: '2026-11-02T10:00:00.000Z' }],
  ] as const)('shows an updating bar over the %s scan while it refetches', (scan, snapshot) => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: scan });
    mocks.query.data = snapshot;
    mocks.query.isFetching = true;
    renderPage();
    expect(screen.getByTestId(`security-scans-${scan}-updating`)).toHaveTextContent('Updating');
    expect(screen.queryByTestId(`security-scans-${scan}-loading`)).not.toBeInTheDocument();
  });
});

describe('SecurityDashboard scan panel headers', () => {
  const findings = [
    { id: 'a', title: 'First', severity: 'high', description: '' },
    { id: 'b', title: 'Second', severity: 'high', description: '' },
    { id: 'c', title: 'Third', severity: 'low', description: '' },
  ];
  const HEADERS = {
    web: {
      title: 'Website',
      pills: 'web-security-findings-summary',
      lastRun: 'web-security-last-run',
      control: 'web-security-run-scan-link',
    },
    cloud: {
      title: 'Cloud baseline',
      pills: 'cloud-security-findings-summary',
      lastRun: 'cloud-security-last-run',
      control: 'cloud-security-run-scan-btn',
    },
    prowler: {
      title: 'Prowler',
      pills: 'prowler-findings-summary',
      lastRun: 'prowler-last-run',
      control: 'prowler-run-scan-schedule',
    },
  } as const;

  beforeEach(() => {
    Object.assign(mocks.query, { isLoading: false, isFetching: false, isError: false });
    mocks.query.data = { status: 'fail', score: 72, findings, checkedAt: '2026-11-02T10:00:00.000Z' };
    signIn({ isAdmin: true });
  });

  it.each(Object.keys(HEADERS) as (keyof typeof HEADERS)[])(
    'opens the %s panel with its name, finding pills, last run and run control',
    scan => {
      fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: scan });
      renderPage();
      const { title, pills, lastRun, control } = HEADERS[scan];
      const header = within(screen.getByTestId(`security-scans-${scan}-header`));
      expect(header.getByRole('heading', { name: title })).toBeInTheDocument();
      expect(header.getByTestId(`${pills}-high`)).toHaveTextContent('2 high');
      expect(header.getByTestId(`${pills}-high`)).toHaveAttribute('data-tone', 'warn');
      expect(header.getByTestId(`${pills}-low`)).toHaveTextContent('1 low');
      expect(header.getByTestId(lastRun)).toHaveTextContent(/^Last run 2 Nov 2026, 10:00 UTC$/);
      expect(header.getByTestId(control)).toBeInTheDocument();
    }
  );

  it('runs the cloud baseline scan from its panel', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: 'cloud' });
    renderPage();
    expect(screen.getByTestId('cloud-security-run-scan-btn')).toHaveTextContent('Run scan');
  });

  it('starts the website scan from its workflow page, opened in a new tab', () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: 'web' });
    renderPage();
    const link = screen.getByTestId('web-security-run-scan-link');
    expect(link).toHaveTextContent('Start on GitHub');
    expect(link).toHaveAttribute(
      'href',
      'https://github.com/Bike4Mind/bike4mind/actions/workflows/website-owasp-zap.yml'
    );
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('shows the Prowler scan as scheduled, with its next run and nothing to start', () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: 'prowler' });
    renderPage();
    const header = within(screen.getByTestId('security-scans-prowler-header'));
    expect(header.getByTestId('prowler-run-scan-schedule')).toHaveTextContent(/^Runs weekly$/);
    const next = header.getByTestId('prowler-run-scan-next');
    expect(next).toHaveTextContent('Scheduled in 5 days');
    expect(next).toHaveAttribute('datetime', '2026-11-09T03:43:00.000Z');
    expect(header.getByText('Runs from an internal pipeline; results appear here after each run.')).toBeInTheDocument();
    expect(screen.queryByTestId('prowler-run-scan-link')).not.toBeInTheDocument();
    expect(screen.queryByTestId('prowler-run-scan-btn')).not.toBeInTheDocument();
  });

  it('marks a last run older than the stale threshold in the panel header', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: 'prowler' });
    mocks.query.data = { status: 'pass', score: 100, findings: [], checkedAt: '2026-09-01T10:00:00.000Z' };
    renderPage();
    expect(screen.getByTestId('prowler-last-run-stale')).toHaveTextContent('Stale');
    expect(screen.getByTestId('prowler-findings-summary')).toHaveTextContent('No findings');
  });

  it('keeps the weekly schedule switch on the website and cloud baseline panels only', () => {
    fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans' });
    renderPage();
    expect(screen.getByTestId('web-security-schedule-toggle')).toBeInTheDocument();
    expect(screen.getByTestId('web-security-schedule-toggle-detail')).toHaveTextContent('Every Sunday at 02:00 UTC.');

    fireEvent.click(screen.getByTestId('scan-summary-stub-cloud'));
    expect(screen.getByTestId('cloud-security-schedule-toggle')).toBeInTheDocument();
  });
});

describe('SecurityDashboard write controls for a delegate', () => {
  // The website scan starts on GitHub and Prowler runs on its own, so neither panel has a run control to gate.
  const SCAN_CONTROLS = {
    web: ['web-security-schedule-toggle'],
    cloud: ['cloud-security-run-scan-btn', 'cloud-security-schedule-toggle'],
  } as const;
  const SNAPSHOT = { status: 'pass', findings: [], checkedAt: '2026-11-02T10:00:00.000Z' };
  // A Joy Switch carries its testid on the root and the disabled flag on its input.
  const isDisabled = (element: HTMLElement) =>
    element.matches(':disabled') || element.querySelector('input')?.disabled === true;
  const controlsFor = (scan: keyof typeof SCAN_CONTROLS) =>
    SCAN_CONTROLS[scan].flatMap(testId => screen.queryAllByTestId(testId));

  beforeEach(() => {
    Object.assign(mocks.query, { data: undefined, isLoading: false, isFetching: false, isError: false });
  });

  it('disables Security settings for a support reader, since the Settings tab needs settings:manage', () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    fakeAdminRouter.reset({ tab: 'security-dashboard' });
    renderPage();
    const button = screen.getByTestId('security-dashboard-settings-btn');
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(fakeAdminRouter.navigate).not.toHaveBeenCalled();
  });

  it('opens Security settings for a delegate holding settings:manage', () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read', 'settings:manage'] });
    fakeAdminRouter.reset({ tab: 'security-dashboard' });
    renderPage();
    fireEvent.click(screen.getByTestId('security-dashboard-settings-btn'));
    expect(fakeAdminRouter.search).toEqual({ tab: 'admin-settings', section: 'security' });
  });

  // null is a scan that loaded with nothing recorded; undefined would still be loading.
  describe.each([
    ['no', null],
    ['a loaded', SNAPSHOT],
  ] as const)('with %s scan', (_state, data) => {
    it.each(Object.keys(SCAN_CONTROLS) as (keyof typeof SCAN_CONTROLS)[])(
      'disables the %s write controls for a support reader',
      scan => {
        mocks.query.data = data;
        signIn({ isAdmin: false, adminPermissions: ['support:read'] });
        fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: scan });
        renderPage();
        const controls = controlsFor(scan);
        expect(controls.length).toBeGreaterThan(0);
        for (const control of controls) expect(isDisabled(control)).toBe(true);
        expect(screen.getAllByTestId('admin-missing-permission-action')[0]).toHaveAttribute(
          'aria-label',
          expect.stringContaining('settings:manage')
        );
      }
    );

    it.each(Object.keys(SCAN_CONTROLS) as (keyof typeof SCAN_CONTROLS)[])(
      'leaves the %s write controls enabled for a settings manager',
      scan => {
        mocks.query.data = data;
        signIn({ isAdmin: false, adminPermissions: ['support:read', 'settings:manage'] });
        fakeAdminRouter.reset({ tab: 'security-dashboard', securityView: 'scans', securityScan: scan });
        renderPage();
        const controls = controlsFor(scan);
        expect(controls.length).toBeGreaterThan(0);
        for (const control of controls) expect(isDisabled(control)).toBe(false);
        expect(screen.queryByTestId('admin-missing-permission-action')).not.toBeInTheDocument();
      }
    );
  });
});
