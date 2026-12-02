import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { ABUSE_CONTROL_GROUPS, abuseControlSettingKeys, settingsMap } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

let serverSettings: { settingName: string; settingValue: unknown }[] = [];
let hiddenKeys: string[] = [];
let isLoading = false;
vi.mock('@client/app/hooks/data/settings', () => ({
  useSettingsFromServer: () => ({
    data: serverSettings,
    isLoading,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useConfig: () => ({ data: { hiddenAdminSettingKeys: hiddenKeys } }),
  useUpdateSettings: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, error: undefined }),
  useFloorAboveMeasuredWarning: () => undefined,
  useScopedSettingOverrides: () => ({ data: [] }),
  useSetScopedSettingOverride: () => ({ mutate: vi.fn(), isPending: false, error: undefined }),
  useClearScopedSettingOverride: () => ({ mutate: vi.fn(), isPending: false, error: undefined }),
}));

const router = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({
  useBlocker: () => ({ status: 'idle' }),
  useRouter: () => ({
    state: { location: { pathname: '/admin', search: { tab: 'security-dashboard' } } },
    navigate: router.navigate,
  }),
  useNavigate: () => router.navigate,
  useSearch: () => ({ tab: 'security-dashboard', securityView: 'abuse-controls' }),
}));

import { useUser } from '@client/app/contexts/UserContext';
import { AbuseControlsView, leavesAbuseControlsView } from './AbuseControlsView';
import { ABUSE_CONTROL_EXTERNAL_LEVERS } from './abuseControlExternalLevers';

const theme = extendTheme({ ...getThemeConfig() });
const renderView = () =>
  render(
    <CssVarsProvider theme={theme}>
      <AbuseControlsView />
    </CssVarsProvider>
  );
const signIn = (user: { isAdmin: boolean; adminPermissions?: string[] }) =>
  useUser.setState({ currentUser: user as unknown as ReturnType<typeof useUser.getState>['currentUser'] });

beforeEach(() => {
  serverSettings = [];
  hiddenKeys = [];
  isLoading = false;
  router.navigate.mockReset();
  signIn({ isAdmin: true });
});

afterEach(() => {
  cleanup();
  useUser.setState({ currentUser: null });
});

describe('AbuseControlsView', () => {
  it('renders a section for each group', () => {
    renderView();
    for (const group of ABUSE_CONTROL_GROUPS) {
      expect(screen.getByTestId(`abuse-controls-${group}-section`)).toBeInTheDocument();
    }
  });

  it('puts an editor for each tagged setting in its own group, with the current value', () => {
    serverSettings = [{ settingName: 'maxSignupsPerIpPerDay', settingValue: 7 }];
    renderView();

    const expected = {
      signup: 'maxSignupsPerIpPerDay',
      spend: 'newAccountSpendCapDays',
      payments: 'paymentRiskMaxAccountsPerCard',
      traffic: 'apiRateLimitFreePerMin',
    } as const;
    for (const [group, key] of Object.entries(expected)) {
      expect(settingsMap[key].abuseControl).toBe(group);
      expect(abuseControlSettingKeys(group as keyof typeof expected)).toContain(key);
      const section = screen.getByTestId(`abuse-controls-${group}-section`);
      expect(within(section).getByTestId(`admin-setting-${key}-input`)).toBeInTheDocument();
    }
    expect(screen.getByTestId('abuse-controls-current-maxSignupsPerIpPerDay')).toHaveTextContent('Current: 7');
  });

  it('renders the string-list editor for blockedEmailDomains under signup', () => {
    renderView();
    const section = screen.getByTestId('abuse-controls-signup-section');
    expect(within(section).getByTestId('admin-setting-blockedEmailDomains-input')).toBeInTheDocument();
  });

  it('shows a setting whose editor lives elsewhere read-only, with a link to its home', () => {
    serverSettings = [{ settingName: 'signupGrantSignupPoolDaily', settingValue: 123 }];
    renderView();

    expect(screen.queryByTestId('admin-setting-signupGrantSignupPoolDaily-input')).toBeNull();
    expect(screen.getByTestId('abuse-controls-row-signupGrantSignupPoolDaily-value')).toHaveTextContent('Current: 123');
    fireEvent.click(screen.getByTestId('abuse-controls-home-link-signupGrantSignupPoolDaily'));
    expect(router.navigate).toHaveBeenCalledWith(expect.objectContaining({ to: '/admin' }));
  });

  it('leaves out a setting the stage hides', () => {
    hiddenKeys = ['maxSignupsPerIpPerDay'];
    renderView();
    expect(screen.queryByTestId('admin-setting-maxSignupsPerIpPerDay-input')).toBeNull();
    expect(screen.getByTestId('admin-setting-maxSignupsPerAsnPerHour-input')).toBeInTheDocument();
  });

  it('hides a child setting while its parent switch is off', () => {
    renderView();
    expect(settingsMap.apiKeyMinAccountAgeDays.dependsOn).toBe('apiKeyTrustGateEnabled');
    serverSettings = [];
    const parentDefault = settingsMap.apiKeyTrustGateEnabled.defaultValue;
    const child = screen.queryByTestId('admin-setting-apiKeyMinAccountAgeDays-input');
    expect(child !== null).toBe(parentDefault === true);
  });

  it('lists the levers set outside the admin without any value', () => {
    renderView();
    const section = screen.getByTestId('abuse-controls-external-section');
    for (const lever of ABUSE_CONTROL_EXTERNAL_LEVERS) {
      expect(within(section).getByTestId(`abuse-controls-external-${lever.name}`)).toHaveTextContent(lever.where);
    }
    expect(within(section).getByText('TURNSTILE_SECRET_KEY')).toBeInTheDocument();
  });

  it('is read-only for a delegate without settings access', () => {
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    renderView();

    expect(screen.getByTestId('abuse-controls-readonly-note')).toHaveTextContent('Missing permission');
    expect(screen.queryByTestId('admin-setting-maxSignupsPerIpPerDay-input')).toBeNull();
    expect(screen.queryByTestId('admin-setting-blockedEmailDomains-input')).toBeNull();
    expect(screen.getByTestId('abuse-controls-row-maxSignupsPerIpPerDay-note')).toHaveTextContent(
      'needs settings access'
    );
    expect(screen.getByTestId('abuse-controls-external-section')).toBeInTheDocument();
    expect(screen.queryByTestId('save-bar')).toBeNull();
  });
});

describe('leavesAbuseControlsView', () => {
  const at = (search: object, pathname = '/admin') => ({ pathname, search });

  it('leaves when the security view changes, the tab changes or the path changes', () => {
    const current = at({ tab: 'security-dashboard', securityView: 'abuse-controls' });
    expect(leavesAbuseControlsView(current, at({ tab: 'security-dashboard' }))).toBe(true);
    expect(leavesAbuseControlsView(current, at({ tab: 'users' }))).toBe(true);
    expect(
      leavesAbuseControlsView(current, at({ tab: 'security-dashboard', securityView: 'abuse-controls' }, '/x'))
    ).toBe(true);
  });

  it('stays when only an unrelated param changes', () => {
    const current = at({ tab: 'security-dashboard', securityView: 'abuse-controls' });
    expect(
      leavesAbuseControlsView(current, at({ tab: 'security-dashboard', securityView: 'abuse-controls', q: 'x' }))
    ).toBe(false);
  });
});
