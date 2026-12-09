import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { MergedIncident, MergedStatus } from '@bike4mind/common/status';
import { IncidentBanner } from './IncidentBanner';

const status = vi.hoisted(() => ({
  merged: null as unknown,
  signedIn: true,
  pageServed: true,
  externalOrigin: null as string | null,
  polls: 0,
}));
vi.mock('@bike4mind/status-ui/data', () => ({
  useStatusData: () => {
    status.polls++;
    return { merged: status.merged };
  },
}));
vi.mock('@client/app/contexts/AdminSettingsContext', () => ({
  useAdminSettingFlag: (key: string) => key === 'statusPagePublicEnabled' && status.pageServed,
}));
vi.mock('@client/app/routes/status/statusSite', () => ({
  externalStatusOrigin: () => status.externalOrigin,
}));
vi.mock('./statusData', () => ({
  statusDataSource: () => ({}),
  statusPageUrl: () => 'https://app.example.com/status',
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (s: unknown) => unknown) => select({ currentUser: status.signedIn ? { id: 'u1' } : null }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const incident = (overrides: Partial<MergedIncident> = {}): MergedIncident => ({
  id: 'k3v9q2m7xa',
  kind: 'incident',
  title: 'Chat responses are slow',
  status: 'investigating',
  impact: 'minor',
  components: [{ slug: 'chat', impact: 'degraded' }],
  startedAt: '2026-11-23T19:00:00Z',
  resolvedAt: null,
  scheduledStartAt: null,
  scheduledEndAt: null,
  completedEarlyAt: null,
  updatedAt: '2026-11-23T19:30:00Z',
  updateCount: 1,
  updates: [],
  active: true,
  unreconciled: false,
  ...overrides,
});

const setIncidents = (incidents: MergedIncident[], mode: MergedStatus['mode'] = 'fresh') => {
  status.merged = { mode, incidents } as Partial<MergedStatus>;
};

const history = (pathname: string) => ({ location: { pathname }, subscribe: () => () => {} });

const renderBanner = (pathname = '/new') =>
  render(<IncidentBanner history={history(pathname)} />, { wrapper: TestWrapper });

describe('IncidentBanner', () => {
  beforeEach(() => {
    sessionStorage.clear();
    status.signedIn = true;
    status.pageServed = true;
    status.externalOrigin = null;
    status.polls = 0;
    setIncidents([]);
  });

  afterEach(() => sessionStorage.clear());

  it('renders nothing while no incident is active', () => {
    renderBanner();
    expect(screen.queryByTestId('status-incident-banner')).toBeNull();
  });

  it('shows an active minor incident with a link to it', () => {
    setIncidents([incident()]);
    renderBanner();
    expect(screen.getByTestId('status-incident-banner-title')).toHaveTextContent('Chat responses are slow');
    expect(screen.getByTestId('status-incident-banner-link').getAttribute('href')).toBe(
      'https://app.example.com/status/incidents/k3v9q2m7xa'
    );
  });

  it('disappears once the incident resolves', () => {
    setIncidents([incident()]);
    const view = renderBanner();
    expect(screen.getByTestId('status-incident-banner')).toBeInTheDocument();
    setIncidents([incident({ status: 'resolved', active: false })]);
    view.rerender(<IncidentBanner history={history('/new')} />);
    expect(screen.queryByTestId('status-incident-banner')).toBeNull();
  });

  it('ignores maintenance and data it could not load', () => {
    setIncidents([incident({ kind: 'maintenance', status: 'scheduled' })]);
    const view = renderBanner();
    expect(screen.queryByTestId('status-incident-banner')).toBeNull();
    setIncidents([incident()], 'unavailable');
    view.rerender(<IncidentBanner history={history('/new')} />);
    expect(screen.queryByTestId('status-incident-banner')).toBeNull();
  });

  it('counts further incidents and links to the status page', () => {
    setIncidents([incident(), incident({ id: 'a1b2c3d4e5', title: 'Uploads failing', impact: 'major' })]);
    renderBanner();
    expect(screen.getByTestId('status-incident-banner-more')).toHaveTextContent('and 1 more incident');
    expect(screen.getByTestId('status-incident-banner-link').getAttribute('href')).toBe(
      'https://app.example.com/status'
    );
  });

  it('stays hidden after dismissal until the incident changes status', () => {
    setIncidents([incident()]);
    const view = renderBanner();
    fireEvent.click(screen.getByTestId('status-incident-banner-dismiss-btn'));
    expect(screen.queryByTestId('status-incident-banner')).toBeNull();

    view.unmount();
    renderBanner();
    expect(screen.queryByTestId('status-incident-banner')).toBeNull();

    setIncidents([incident({ status: 'identified' })]);
    view.unmount();
    renderBanner();
    expect(screen.getByTestId('status-incident-banner')).toBeInTheDocument();
  });

  it('is hidden for signed-out users and on the status pages', () => {
    setIncidents([incident()]);
    status.signedIn = false;
    const view = renderBanner();
    expect(screen.queryByTestId('status-incident-banner')).toBeNull();
    view.unmount();

    status.signedIn = true;
    renderBanner('/status/incidents/k3v9q2m7xa');
    expect(screen.queryByTestId('status-incident-banner')).toBeNull();
  });

  it('does not poll the status files while the status page is off', () => {
    setIncidents([incident()]);
    status.pageServed = false;
    renderBanner();
    expect(screen.queryByTestId('status-incident-banner')).toBeNull();
    expect(status.polls).toBe(0);
  });

  it('polls an external status site whatever the in-app page setting', () => {
    setIncidents([incident()]);
    status.pageServed = false;
    status.externalOrigin = 'https://status.example.com';
    renderBanner();
    expect(screen.getByTestId('status-incident-banner')).toBeInTheDocument();
  });
});
