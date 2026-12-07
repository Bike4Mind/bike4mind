import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import en from '@client/app/locales/en.json';
import type { MergedIncident, MergedStatus } from '@bike4mind/common/status';
import { IncidentBanner } from './IncidentBanner';

const status = vi.hoisted(() => ({ merged: null as unknown, signedIn: true, userId: 'u1' }));
vi.mock('@bike4mind/status-ui/data', () => ({
  useStatusData: () => ({ merged: status.merged }),
}));
vi.mock('./statusData', () => ({
  statusDataSource: () => ({}),
  statusPageUrl: () => 'https://app.example.com/status',
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (s: unknown) => unknown) => select({ currentUser: status.signedIn ? { id: status.userId } : null }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const i18n = i18next.createInstance();
void i18n.init({ lng: 'en', resources: { en: { translation: en } } });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <I18nextProvider i18n={i18n}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </I18nextProvider>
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
    status.userId = 'u1';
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

  it('leads with the most severe incident even when a milder one updated later', () => {
    setIncidents([
      incident({ id: 'minor00001', title: 'Slow uploads', impact: 'minor', updatedAt: '2026-11-23T20:00:00Z' }),
      incident({ id: 'crit000001', title: 'Chat is down', impact: 'critical', updatedAt: '2026-11-23T19:00:00Z' }),
    ]);
    renderBanner();
    expect(screen.getByTestId('status-incident-banner-title')).toHaveTextContent('Chat is down');
    expect(screen.getByTestId('status-incident-banner')).toHaveClass('MuiAlert-colorDanger');
  });

  it('keeps a dismissal per user', () => {
    setIncidents([incident()]);
    const view = renderBanner();
    fireEvent.click(screen.getByTestId('status-incident-banner-dismiss-btn'));
    view.unmount();

    status.userId = 'u2';
    renderBanner();
    expect(screen.getByTestId('status-incident-banner')).toBeInTheDocument();
  });
});
