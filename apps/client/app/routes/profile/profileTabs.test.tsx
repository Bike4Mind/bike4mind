import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Mocks
const mockNavigate = vi.fn();
let searchValue: Record<string, unknown> = {};
let mockUser: Record<string, unknown> | null = { id: 'u1', name: 'Test User', isAdmin: false };
let mockPublishedArtifacts: unknown[] = [];
/** listMyPublishedArtifacts returns a page envelope; the profile screen reads `total`. */
const asPage = (rows: unknown[]) => ({
  artifacts: rows,
  total: rows.length,
  limit: 1,
  skip: 0,
  facets: { kind: {}, visibility: {}, gate: {}, comments: 0 },
});

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
  useSearch: () => searchValue,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: mockUser }),
}));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSession: undefined }),
}));

vi.mock('@client/app/hooks/data/user', () => ({
  useGetFriendRequests: () => ({ data: [] }),
}));

vi.mock('@client/app/hooks/useDocumentTitle', () => ({
  useDocumentTitle: () => undefined,
}));

vi.mock('@client/app/components/help', () => ({
  ContextHelpButton: () => null,
}));

vi.mock('@client/app/utils/publishApi', () => ({
  listMyPublishedArtifacts: () => Promise.resolve(asPage(mockPublishedArtifacts)),
}));

// next/dynamic + static tab content are irrelevant to the strip itself; stub them
// so the test stays focused on which tabs render and the redirect behavior.
vi.mock('next/dynamic', () => ({
  default: () => () => null,
}));
vi.mock('@client/app/components/ProfileModal/ProfileDetailTabContent', () => ({
  default: () => <div data-testid="profile-detail-stub" />,
}));
vi.mock('@client/app/components/ProfileModal/CommunityTabContent', () => ({
  default: () => <div data-testid="community-stub" />,
}));

import ProfilePage from './index';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: React.ReactNode }) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
    </QueryClientProvider>
  );
};

const renderPage = () =>
  render(
    <Wrapper>
      <ProfilePage />
    </Wrapper>
  );

describe('ProfilePage tab strip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    searchValue = {};
    mockUser = { id: 'u1', name: 'Test User', isAdmin: false };
    mockPublishedArtifacts = [];
  });

  it('renders the core tabs visible to all users (no Published with no artifacts)', () => {
    renderPage();

    expect(screen.getByTestId('profile-tab')).toBeInTheDocument();
    expect(screen.getByTestId('community-tab')).toBeInTheDocument();
    expect(screen.getByTestId('settings-tab')).toBeInTheDocument();
    expect(screen.getByTestId('usage-tab')).toBeInTheDocument();
    expect(screen.getByTestId('integrations-tab')).toBeInTheDocument();
    expect(screen.getByTestId('security-tab')).toBeInTheDocument();
    // No published artifacts: Published tab hidden
    expect(screen.queryByTestId('published-tab')).not.toBeInTheDocument();
  });

  // A phone hides each tab's text label and shows only the icon, so the tab needs its own name.
  it('gives every tab and the close button an accessible name', () => {
    renderPage();

    for (const name of [
      'profile.title',
      'community.title',
      'settings.title',
      'API Keys',
      'Usage',
      'Integrations',
      'Security',
    ]) {
      expect(screen.getByRole('tab', { name })).toBeInTheDocument();
    }
    expect(screen.getByTestId('profile-close-btn')).toHaveAccessibleName('Close');
  });

  // jsdom matches no min-width query, so getComputedStyle cannot see either breakpoint. Read each
  // label's per-breakpoint display from the CSSOM instead of from emotion's CSS text.
  it('shows only the active tab label below sm, and every label from sm up', () => {
    searchValue = { tab: 'settings' };
    renderPage();

    const { xs, sm } = appTheme.breakpoints.values;
    const displayAt = (el: HTMLElement, minWidth: number) =>
      Array.from(document.styleSheets)
        .flatMap(sheet => Array.from(sheet.cssRules))
        .filter((rule): rule is CSSMediaRule => rule instanceof CSSMediaRule)
        .filter(rule => new RegExp(`min-width:\\s*${minWidth}px`).test(rule.conditionText))
        .flatMap(rule => Array.from(rule.cssRules))
        .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && el.matches(rule.selectorText))
        .map(rule => rule.style.display)
        .filter(Boolean)
        .at(-1);
    const labelOf = (tabTestId: string) => within(screen.getByTestId(tabTestId)).getByTestId('profile-tab-label');
    const labels = screen.getAllByTestId('profile-tab-label');

    expect(labelOf('settings-tab')).toHaveTextContent('settings.title');
    expect(displayAt(labelOf('settings-tab'), xs)).toBe('block');
    expect(displayAt(labelOf('usage-tab'), xs)).toBe('none');
    expect(labels.filter(el => displayAt(el, xs) === 'block')).toHaveLength(1);
    expect(labels.every(el => displayAt(el, sm) === 'block')).toBe(true);
  });

  it('scrolls a deep-linked tab into view in the overflowing phone strip', () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      searchValue = { tab: 'integrations' };
      renderPage();

      expect(scrollIntoView.mock.contexts.at(-1)).toBe(screen.getByTestId('integrations-tab'));
    } finally {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('treats the Profile tab as active when no tab is in the URL', () => {
    renderPage();

    expect(within(screen.getByTestId('profile-tab')).getByTestId('profile-tab-label')).toHaveAttribute(
      'data-active',
      'true'
    );
  });

  it('shows the Security tab for admin users', () => {
    mockUser = { id: 'u1', name: 'Admin User', isAdmin: true };
    renderPage();

    expect(screen.getByTestId('security-tab')).toBeInTheDocument();
  });

  it('shows the Security tab for non-admin users', () => {
    mockUser = { id: 'u1', name: 'Test User', isAdmin: false };
    renderPage();

    expect(screen.getByTestId('security-tab')).toBeInTheDocument();
  });

  it('no longer renders the tabs that moved into /admin or Settings', () => {
    renderPage();

    // Admin moved to /admin; System Prompts / Credit Analytics / Email Inbox /
    // Mementos became Settings sub-tabs; none should appear in the top strip.
    const strip = screen.getByTestId('profile-tablist');
    expect(strip).not.toHaveTextContent('admin.title');
    expect(strip).not.toHaveTextContent('credits.analytics');
    expect(strip).not.toHaveTextContent('Email Inbox');
    expect(strip).not.toHaveTextContent('mementos.title');
  });

  it('redirects the legacy ?tab=admin-settings deep link to the Admin Settings tab', () => {
    searchValue = { tab: 'admin-settings' };
    renderPage();

    expect(mockNavigate).toHaveBeenCalledWith({
      to: '/admin',
      search: { tab: 'admin-settings' },
      replace: true,
    });
    expect(mockNavigate).toHaveBeenCalledTimes(1);
  });

  it('redirects legacy Settings deep links to the matching sub-tab', () => {
    const cases: Array<[string, string]> = [
      ['system-prompts', 'custom-instructions'],
      ['email-inbox', 'email-inbox'],
      ['mementos', 'mementos'],
    ];

    for (const [legacy, subtab] of cases) {
      vi.clearAllMocks();
      searchValue = { tab: legacy };
      const { unmount } = renderPage();
      expect(mockNavigate).toHaveBeenCalledWith({
        to: '/profile',
        search: { tab: 'settings', subtab },
        replace: true,
      });
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  // Credit Usage moved out of Settings->Billing into its own top-level `usage`
  // tab. Both the legacy top-level alias and the old Settings sub-tab deep link redirect
  // to it so bookmarks keep working.
  it('redirects legacy Credit Usage deep links to the usage tab', () => {
    const cases: Array<Record<string, string>> = [{ tab: 'credit-analysis' }, { tab: 'settings', subtab: 'billing' }];

    for (const search of cases) {
      vi.clearAllMocks();
      searchValue = search;
      const { unmount } = renderPage();
      expect(mockNavigate).toHaveBeenCalledWith({
        to: '/profile',
        search: { tab: 'usage' },
        replace: true,
      });
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it('redirects the legacy Settings security section deep link to the Security tab', () => {
    searchValue = { tab: 'settings', section: 'security' };
    renderPage();

    expect(mockNavigate).toHaveBeenCalledWith({
      to: '/profile',
      search: { tab: 'security' },
      replace: true,
    });
    expect(mockNavigate).toHaveBeenCalledTimes(1);
  });

  it('does not redirect for a current, valid tab', () => {
    searchValue = { tab: 'settings' };
    renderPage();

    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('falls back to the Profile tab and corrects the URL for an unknown ?tab= value', () => {
    searchValue = { tab: 'foo' };
    renderPage();

    expect(within(screen.getByTestId('profile-tab')).getByTestId('profile-tab-label')).toHaveAttribute(
      'data-active',
      'true'
    );
    expect(mockNavigate).toHaveBeenCalledWith({ to: '/profile', search: { tab: '' }, replace: true });
  });

  it('treats Object.prototype names and non-string ?tab= values as unknown', () => {
    for (const tab of ['constructor', 'toString', 42, 0, false, null]) {
      vi.clearAllMocks();
      searchValue = { tab };
      const { unmount } = renderPage();
      expect(mockNavigate).toHaveBeenCalledTimes(1);
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/profile', search: { tab: '' }, replace: true });
      unmount();
    }
  });

  it('does not treat the empty Profile value or any current tab as unknown', () => {
    for (const tab of ['', 'community', 'settings', 'api-keys', 'usage', 'integrations', 'security', 'published']) {
      vi.clearAllMocks();
      searchValue = { tab };
      const { unmount } = renderPage();
      expect(mockNavigate).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('does not redirect anyone away from ?tab=security', () => {
    for (const isAdmin of [false, true]) {
      vi.clearAllMocks();
      mockUser = { id: 'u1', name: 'Test User', isAdmin };
      searchValue = { tab: 'security' };
      const { unmount } = renderPage();
      expect(mockNavigate).not.toHaveBeenCalled();
      unmount();
    }
  });

  // The side nav links to ?tab=published for everyone, so a user with nothing published must land
  // on the tab (and its empty state) rather than be bounced back to Profile.
  it('shows the Live Artifacts tab for ?tab=published even with nothing published', async () => {
    searchValue = { tab: 'published' };
    renderPage();

    expect(screen.getByTestId('published-tab')).toHaveAttribute('aria-selected', 'true');
    // Let the published-artifacts query settle so a late redirect would be caught.
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('published-tab')).toBeInTheDocument();
  });

  it('shows the Live Artifacts tab on other tabs once the user has published something', async () => {
    mockPublishedArtifacts = [{ publicId: 'pub-1' }];
    searchValue = { tab: 'settings' };
    renderPage();

    expect(await screen.findByTestId('published-tab')).toBeInTheDocument();
  });
});
