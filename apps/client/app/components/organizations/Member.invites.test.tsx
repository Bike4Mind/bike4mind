import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { IOrganizationDocument, Permission } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import en from '@client/app/locales/en.json';
import OrganizationMembers from './Member';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  viewer: { id: 'delegate', isAdmin: false, adminPermissions: ['orgs:manage'] } as Record<string, unknown>,
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: mocks.get, put: vi.fn(), post: vi.fn() } }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: mocks.viewer }) }));
vi.mock('@client/app/hooks/data/user', () => ({
  useGetOrganizationUsers: () => ({ data: [{ id: 'm1', name: 'Member One' }], isLoading: false, isError: false }),
  useGetUsers: () => ({ data: { users: [] }, isFetching: false }),
}));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('./InviteLinksPanel', () => ({ default: () => null }));
vi.mock('./OrgBudgetAlertsCard', () => ({ default: () => null }));
vi.mock('./MyOrgNotificationPrefsCard', () => ({ default: () => null }));
vi.mock('./UserCard', () => ({ default: () => null }));

const i18nInstance = i18next.createInstance();
void i18nInstance.init({ lng: 'en', resources: { en: { translation: en } }, initAsync: false });
const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <I18nextProvider i18n={i18nInstance}>
      <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
    </I18nextProvider>
  </QueryClientProvider>
);

const organization = {
  id: 'org1',
  userId: 'owner1',
  seats: 5,
  adminUserIds: [],
  users: [{ userId: 'member', permissions: [Permission.read] }],
  userDetails: [],
} as unknown as IOrganizationDocument;

const INVITES_URL = '/api/organizations/org1/invites';
const invitesCalls = () => mocks.get.mock.calls.filter(([url]) => url === INVITES_URL);

describe('OrganizationMembers invitations read', () => {
  beforeEach(() => {
    mocks.get.mockReset().mockImplementation(async (url: string) => {
      if (url === INVITES_URL) throw Object.assign(new Error('Forbidden'), { response: { status: 403 } });
      if (url === '/api/organizations/org1') return { data: organization };
      return { data: [] };
    });
  });

  it('never requests invitations for an orgs:manage delegate, and does not claim 0 pending', async () => {
    mocks.viewer = { id: 'delegate', isAdmin: false, adminPermissions: ['orgs:manage'] };
    render(<OrganizationMembers organization={organization} />, { wrapper: TestWrapper });

    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith('/api/organizations/org1', expect.anything()));
    await waitFor(() => expect(screen.getByTestId('organization-members-seats-breakdown')).toBeTruthy());
    expect(invitesCalls()).toHaveLength(0);
    expect(screen.queryByTestId('organization-pending-invites-error')).toBeNull();
    expect(screen.getByTestId('organization-members-seats-breakdown').textContent).not.toContain('0 pending');
    expect(screen.queryByTestId('organization-members-seats-available')).toBeNull();
  });

  it('fetches invitations for an org member', async () => {
    mocks.viewer = { id: 'member', isAdmin: false };
    mocks.get.mockImplementation(async (url: string) =>
      url === '/api/organizations/org1' ? { data: organization } : { data: [] }
    );
    render(<OrganizationMembers organization={organization} />, { wrapper: TestWrapper });

    await waitFor(() => expect(invitesCalls().length).toBeGreaterThan(0));
    await waitFor(() =>
      expect(screen.getByTestId('organization-members-seats-breakdown').textContent).toContain('0 pending')
    );
  });
});
