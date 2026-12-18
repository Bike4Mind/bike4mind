import type { ReactNode } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_TAB_PARAM, ADMIN_USERS_TAB_SLUG } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import type { AiAdvisorySummaryResponse } from '@client/app/hooks/data/aiAdvisory';
import { AiAdvisoryStrip } from './AiAdvisoryStrip';
import { useUser } from '@client/app/contexts/UserContext';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  data: undefined as AiAdvisorySummaryResponse | undefined,
  options: undefined as { enabled?: boolean } | undefined,
}));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('@client/app/hooks/data/aiAdvisory', () => ({
  useAiAdvisory: (options?: { enabled?: boolean }) => {
    mocks.options = options;
    return { data: mocks.data };
  },
}));
vi.mock('../CampaignWatches/WatchAccountsButton', () => ({
  WatchAccountsButton: ({
    label,
    userIds,
    incomplete,
  }: {
    label?: string;
    userIds: string[];
    incomplete?: boolean;
  }) => (
    <span
      data-testid="watch-accounts-stub"
      data-label={label ?? ''}
      data-user-ids={userIds.join(',')}
      data-incomplete={String(incomplete)}
    />
  ),
}));
vi.mock('../BlockedIPs/IpBlockDialogs', () => ({
  BlockIpDialog: ({ initialIp }: { initialIp: string }) => <div data-testid="block-ip-dialog">{initialIp}</div>,
}));

const theme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => <CssVarsProvider theme={theme}>{children}</CssVarsProvider>;

const advisory = (userId: string, detector: 'accountCampaign' | 'signupNetworkBurst') => ({
  userId,
  detectionId: 'd'.repeat(24),
  detector,
  abuseProbability: 0.9,
  assessedAt: '2026-11-05T11:00:00.000Z',
});

const summary = (overrides: Partial<AiAdvisorySummaryResponse> = {}): AiAdvisorySummaryResponse => ({
  since: '2026-11-04T12:00:00.000Z',
  advisories: [],
  networks: [],
  mailDomains: [],
  linkedAccounts: [],
  linkedAccountsStatus: 'complete',
  truncated: false,
  ...overrides,
});

type CurrentUser = ReturnType<typeof useUser.getState>['currentUser'];
const signIn = (user: { isAdmin: boolean; adminPermissions?: string[] }) =>
  useUser.setState({ currentUser: user as unknown as CurrentUser });

describe('AiAdvisoryStrip', () => {
  beforeEach(() => {
    signIn({ isAdmin: true });
    vi.clearAllMocks();
    mocks.data = undefined;
  });

  it.each([
    ['a full admin', { isAdmin: true }, true],
    ['a support:read delegate', { isAdmin: false, adminPermissions: ['support:read'] }, true],
    ['an analytics:read-only delegate', { isAdmin: false, adminPermissions: ['analytics:read'] }, false],
  ])('requests the advisory only for a viewer who can read it: %s', (_label, user, enabled) => {
    signIn(user);
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    expect(mocks.options).toEqual({ enabled });
  });

  it('renders nothing while loading or when nothing is flagged', () => {
    const { container, rerender } = render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    expect(container).toBeEmptyDOMElement();
    mocks.data = summary();
    rerender(<AiAdvisoryStrip />);
    expect(container).toBeEmptyDOMElement();
  });

  it('counts the flagged accounts, names the top signal and links Review to the filtered Users list', () => {
    mocks.data = summary({
      advisories: [
        advisory('1'.repeat(24), 'accountCampaign'),
        advisory('2'.repeat(24), 'accountCampaign'),
        advisory('3'.repeat(24), 'signupNetworkBurst'),
      ],
    });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    expect(screen.getByTestId('admin-dashboard-ai-advisory-summary')).toHaveTextContent(
      '3 accounts likely abuse (last 24h, unreviewed) \u00b7 top signal: Account campaign'
    );
    fireEvent.click(screen.getByTestId('admin-dashboard-ai-advisory-review-btn'));
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/admin',
      search: expect.objectContaining({ [ADMIN_TAB_PARAM]: ADMIN_USERS_TAB_SLUG, aiVerdict: 'abuse' }),
    });
  });

  it.each([true, false])('passes truncated=%s to the watch button as incomplete', truncated => {
    mocks.data = summary({ advisories: [advisory('1'.repeat(24), 'accountCampaign')], truncated });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    expect(screen.getByTestId('watch-accounts-stub')).toHaveAttribute('data-incomplete', String(truncated));
  });

  it('offers to block a shared IP and to open a shared domain, acting on neither by itself', () => {
    mocks.data = summary({
      advisories: [advisory('1'.repeat(24), 'accountCampaign')],
      networks: [
        { ip: '10.0.0.1', country: 'EG', asnOrg: 'Org', hosting: false, accountCount: 2, detectorWouldBlock: false },
      ],
      mailDomains: [{ domain: 'example.test', accountCount: 2 }],
    });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    expect(screen.queryByTestId('block-ip-dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('admin-dashboard-ai-advisory-ip-10.0.0.1'));
    expect(screen.getByTestId('block-ip-dialog')).toHaveTextContent('10.0.0.1');

    fireEvent.click(screen.getByTestId('admin-dashboard-ai-advisory-domain-example.test'));
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/admin',
      search: expect.objectContaining({ [ADMIN_TAB_PARAM]: ADMIN_USERS_TAB_SLUG, domain: 'example.test' }),
    });
  });

  it('marks a capped count', () => {
    mocks.data = summary({ advisories: [advisory('1'.repeat(24), 'accountCampaign')], truncated: true });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    expect(screen.getByTestId('admin-dashboard-ai-advisory-summary')).toHaveTextContent('1+ account likely abuse');
  });

  it('shows exact-IP candidates separately with provenance links and no inherited probability', () => {
    mocks.data = summary({
      advisories: [advisory('1'.repeat(24), 'accountCampaign')],
      linkedAccounts: [
        {
          userId: '2'.repeat(24),
          name: 'Example candidate',
          links: [{ sourceUserId: '1'.repeat(24), ip: '198.51.100.10', sourceKind: 'signup', candidateKind: 'login' }],
        },
      ],
    });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    const section = screen.getByTestId('ai-advisory-linked-accounts');
    expect(section).toHaveTextContent('1 linked account to review - not AI abuse verdicts');
    expect(section).toHaveTextContent('login IP 198.51.100.10');
    expect(section).toHaveTextContent('No name-only or JA4-only matches');
    expect(screen.getByText('Example candidate')).toHaveAttribute('href', `/admin/users/${'2'.repeat(24)}`);
    expect(screen.getByText("flagged account's signup IP")).toHaveAttribute(
      'href',
      `/admin/users/${'1'.repeat(24)}?tab=signins`
    );
    expect(screen.getByTestId('admin-dashboard-ai-advisory-summary')).toHaveTextContent('1 account likely abuse');
  });
  it.each([
    ['complete', false, false],
    ['complete', true, true],
    ['truncated', false, true],
  ] as const)(
    'watches flagged and linked accounts together (scan %s, advisory truncated=%s, incomplete=%s)',
    (linkedAccountsStatus, truncated, incomplete) => {
      const flaggedId = '1'.repeat(24);
      const linkedId = '2'.repeat(24);
      mocks.data = summary({
        advisories: [advisory(flaggedId, 'accountCampaign')],
        linkedAccounts: [
          {
            userId: linkedId,
            name: 'Example candidate',
            links: [{ sourceUserId: flaggedId, ip: '198.51.100.10', sourceKind: 'signup', candidateKind: 'login' }],
          },
        ],
        linkedAccountsStatus,
        truncated,
      });
      render(<AiAdvisoryStrip />, { wrapper: Wrapper });
      const combined = screen
        .getAllByTestId('watch-accounts-stub')
        .find(stub => stub.getAttribute('data-label') === 'Watch flagged and linked accounts');
      expect(combined).toHaveAttribute('data-user-ids', `${flaggedId},${linkedId}`);
      expect(combined).toHaveAttribute('data-incomplete', String(incomplete));
    }
  );

  it('shows only the failed alert when the linked-account check failed', () => {
    mocks.data = summary({ advisories: [advisory('1'.repeat(24), 'accountCampaign')], linkedAccountsStatus: 'failed' });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    expect(screen.getByText('Linked accounts could not be checked.', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText('The linked-account scan reached a cap.', { exact: false })).not.toBeInTheDocument();
  });

  it('shows only the cap alert when the linked-account scan was truncated', () => {
    mocks.data = summary({
      advisories: [advisory('1'.repeat(24), 'accountCampaign')],
      linkedAccountsStatus: 'truncated',
    });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    expect(screen.getByText('The linked-account scan reached a cap.', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText('Linked accounts could not be checked.', { exact: false })).not.toBeInTheDocument();
  });

  it('navigates within the SPA when either related-account link is clicked', () => {
    const candidateId = '2'.repeat(24);
    const sourceId = '1'.repeat(24);
    mocks.data = summary({
      advisories: [advisory(sourceId, 'accountCampaign')],
      linkedAccounts: [
        {
          userId: candidateId,
          name: 'Example candidate',
          links: [{ sourceUserId: sourceId, ip: '198.51.100.10', sourceKind: 'signup', candidateKind: 'login' }],
        },
      ],
    });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    fireEvent.click(screen.getByTestId(`ai-advisory-linked-account-${candidateId}`));
    expect(mocks.navigate).toHaveBeenNthCalledWith(1, {
      to: '/admin/users/$userId',
      params: { userId: candidateId },
    });
    fireEvent.click(
      screen.getByTestId(`ai-advisory-linked-source-${candidateId}-${sourceId}-198.51.100.10-signup-login`)
    );
    expect(mocks.navigate).toHaveBeenNthCalledWith(2, {
      to: '/admin/users/$userId',
      params: { userId: sourceId },
      search: { tab: 'signins' },
    });
  });
});

describe('AiAdvisoryStrip block IP for a delegate', () => {
  const sharedNetwork = () =>
    summary({
      advisories: [advisory('1'.repeat(24), 'accountCampaign')],
      networks: [
        { ip: '10.0.0.1', country: 'EG', asnOrg: 'Org', hosting: false, accountCount: 2, detectorWouldBlock: false },
      ],
      mailDomains: [{ domain: 'example.test', accountCount: 2 }],
    });

  it('disables Block IP for a support reader, since blocking needs settings:manage', () => {
    mocks.data = sharedNetwork();
    signIn({ isAdmin: false, adminPermissions: ['support:read'] });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    expect(screen.getByTestId('admin-dashboard-ai-advisory-ip-10.0.0.1')).toBeDisabled();
    fireEvent.click(screen.getByTestId('admin-dashboard-ai-advisory-ip-10.0.0.1'));
    expect(screen.queryByTestId('block-ip-dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-dashboard-ai-advisory-domain-example.test')).not.toBeDisabled();
  });

  it('opens Block IP for a delegate holding settings:manage', () => {
    mocks.data = sharedNetwork();
    signIn({ isAdmin: false, adminPermissions: ['support:read', 'settings:manage'] });
    render(<AiAdvisoryStrip />, { wrapper: Wrapper });
    fireEvent.click(screen.getByTestId('admin-dashboard-ai-advisory-ip-10.0.0.1'));
    expect(screen.getByTestId('block-ip-dialog')).toHaveTextContent('10.0.0.1');
  });
});
