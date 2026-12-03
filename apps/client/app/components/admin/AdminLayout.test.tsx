import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { getThemeConfig } from '@client/app/utils/themes';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import {
  AdminLayoutRoute,
  isAdminModelsDetailPath,
  isAdminSubscriptionDetailPath,
  isAdminUserProfilePath,
} from './AdminLayout';
import { AdminTab } from './adminSidebarConfig';
import type { ContributedAdminPage } from './adminContributedPages';
import { useAdminModal } from './useAdminModal';

const mockUseUser = vi.fn();
const profileRendered = vi.fn();
const modelRendered = vi.fn();
const contributedRendered = vi.fn();

vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => mockUseUser() }));
vi.mock('@client/app/utils/user', () => ({ userIsDeveloper: () => false }));
vi.mock('@client/app/hooks/data/entitlements', () => ({
  useEntitlements: () => ({ data: undefined, isSuccess: false, isError: false }),
}));
vi.mock('@client/app/contexts/ProviderBundle', () => ({
  ProviderBundle: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
const mockActionCounts = vi.hoisted(() =>
  vi.fn((_opts: { enabled: boolean }): { data: Record<string, number> | undefined } => ({ data: undefined }))
);
vi.mock('@client/app/hooks/data/adminActionCounts', () => ({
  adminActionCountsQueryKey: ['admin', 'action-counts'],
  useAdminActionCounts: mockActionCounts,
}));
vi.mock('./Subscriptions/subscriptionsLastSeen', () => ({ useNewSubscriptionsDot: () => false }));
vi.mock('@client/app/hooks/useHelpKeyboardShortcut', () => ({ useHelpKeyboardShortcut: () => undefined }));
vi.mock('../help', () => ({ HelpPanel: () => null }));

const theme = extendTheme({ ...getThemeConfig() });

let queryClient = new QueryClient();

const renderAt = async (path: string) => {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const layoutRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: 'admin-layout',
    component: () => <AdminLayoutRoute fallback={<div>loading</div>} />,
  });
  const consoleRoute = createRoute({
    getParentRoute: () => layoutRoute,
    path: '/admin',
    component: () => <div data-testid="console-page">console</div>,
  });
  const profileRoute = createRoute({
    getParentRoute: () => layoutRoute,
    path: '/admin/users/$userId',
    component: () => {
      profileRendered();
      return <div data-testid="profile-page">profile</div>;
    },
  });
  const modelRoute = createRoute({
    getParentRoute: () => layoutRoute,
    path: '/admin/models/$',
    component: () => {
      modelRendered();
      return <div data-testid="model-page">model</div>;
    },
  });
  const qaRoute = createRoute({
    getParentRoute: () => layoutRoute,
    path: '/admin/qa',
    component: () => <div data-testid="qa-page">qa</div>,
  });
  const newRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/new',
    component: () => <div data-testid="new-page">new</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      layoutRoute.addChildren([consoleRoute, profileRoute, modelRoute, qaRoute]),
      newRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <CssVarsProvider theme={theme}>
          <RouterProvider router={router} />
        </CssVarsProvider>
      </QueryClientProvider>
    );
  });
  return router;
};

const desktopSidebar = () => screen.getAllByTestId('admin-sidebar-nav')[0];

describe('AdminLayoutRoute', () => {
  beforeEach(() => {
    queryClient = new QueryClient();
    mockActionCounts.mockImplementation(() => ({ data: undefined }));
    window.localStorage.clear();
    useAdminModal.setState({ activeTab: AdminTab.Dashboard });
  });

  afterEach(() => {
    vi.clearAllMocks();
    useAccessToken.setState({ impersonating: false });
  });

  it.each(['/admin', '/admin?tab=modals', '/admin/users/0123456789abcdef01234567'])(
    'sends a non-admin on %s to /new without rendering the shell',
    async path => {
      mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: false, tags: [] } });

      const router = await renderAt(path);

      await waitFor(() => expect(router.state.location.pathname).toBe('/new'));
      expect(screen.queryByTestId('admin-layout')).toBeNull();
      expect(screen.queryByTestId('console-page')).toBeNull();
      expect(screen.queryByTestId('profile-page')).toBeNull();
    }
  );

  describe('a delegated admin', () => {
    const delegate = (adminPermissions: string[]) => ({
      currentUser: { id: 'u1', name: 'Dee', isAdmin: false, adminPermissions, tags: [] },
    });

    it('with settings:manage enters the console and sees only the tabs they may open', async () => {
      mockUseUser.mockReturnValue(delegate(['settings:manage']));

      await renderAt('/admin');

      const layout = await screen.findByTestId('admin-layout');
      expect(within(layout).getByTestId('console-page')).toBeInTheDocument();
      const sidebar = desktopSidebar();
      expect(within(sidebar).getByTestId('admin-modals-tab-btn')).toBeInTheDocument();
      expect(within(sidebar).queryByTestId('admin-users-tab-btn')).toBeNull();
      expect(within(sidebar).queryByTestId('admin-dashboard-tab-btn')).toBeNull();
      expect(within(sidebar).queryByText('Credits')).toBeNull();
      expect(within(sidebar).getByText('Delegated admin')).toBeInTheDocument();
    });

    it('with support:read enters the console and sees the support tabs', async () => {
      mockUseUser.mockReturnValue(delegate(['support:read']));

      await renderAt('/admin');

      await screen.findByTestId('admin-layout');
      const sidebar = desktopSidebar();
      expect(within(sidebar).getByTestId('admin-approvals-btn')).toBeInTheDocument();
      expect(within(sidebar).getByTestId('admin-dashboard-tab-btn')).toBeInTheDocument();
      expect(within(sidebar).getByTestId('admin-revenue-btn')).toBeInTheDocument();
      expect(within(sidebar).getByText('Credits')).toBeInTheDocument();
      expect(within(sidebar).queryByTestId('admin-modals-tab-btn')).toBeNull();
      expect(within(sidebar).queryByTestId('admin-users-tab-btn')).toBeNull();
    });

    it('with users:moderate alone does not see Dashboard, Revenue or Credits', async () => {
      mockUseUser.mockReturnValue(delegate(['users:moderate']));

      await renderAt('/admin');

      await screen.findByTestId('admin-layout');
      const sidebar = desktopSidebar();
      expect(within(sidebar).queryByTestId('admin-dashboard-tab-btn')).toBeNull();
      expect(within(sidebar).queryByTestId('admin-revenue-btn')).toBeNull();
      expect(within(sidebar).queryByText('Credits')).toBeNull();
    });

    it('with settings:manage can follow a Modals deep link', async () => {
      mockUseUser.mockReturnValue(delegate(['settings:manage']));

      const router = await renderAt('/admin?tab=modals');

      expect(await screen.findByTestId('console-page')).toBeInTheDocument();
      expect(router.state.location.pathname).toBe('/admin');
      expect(router.state.location.search).toEqual({ tab: 'modals' });
      expect(within(desktopSidebar()).getByTestId('admin-modals-tab-btn')).toBeInTheDocument();
      expect(within(desktopSidebar()).queryByTestId('admin-users-tab-btn')).toBeNull();
    });

    it('with settings:manage can leave a denied detail page for Modals', async () => {
      mockUseUser.mockReturnValue(delegate(['settings:manage']));
      const router = await renderAt('/admin/users/0123456789abcdef01234567');
      await screen.findByTestId('admin-missing-permission-state');

      fireEvent.click(within(desktopSidebar()).getByTestId('admin-modals-tab-btn'));

      await waitFor(() => expect(router.state.location.pathname).toBe('/admin'));
      expect(router.state.location.search).toEqual({ tab: 'modals' });
      expect(useAdminModal.getState().activeTab).toBe(AdminTab.Modals);
      expect(await screen.findByTestId('console-page')).toBeInTheDocument();
      expect(profileRendered).not.toHaveBeenCalled();
    });

    it('whose permissions open no tab is sent to /new', async () => {
      mockUseUser.mockReturnValue(delegate(['users:impersonate']));

      const router = await renderAt('/admin');

      await waitFor(() => expect(router.state.location.pathname).toBe('/new'));
      expect(screen.queryByTestId('admin-layout')).toBeNull();
    });

    it('cannot open a user profile, whose Users tab they may not open', async () => {
      mockUseUser.mockReturnValue(delegate(['settings:manage']));

      const router = await renderAt('/admin/users/0123456789abcdef01234567');

      const state = await screen.findByTestId('admin-missing-permission-state');
      expect(state).toHaveTextContent('Full admin access required');
      expect(router.state.location.pathname).toBe('/admin/users/0123456789abcdef01234567');
      // Never rendered, not just hidden: a mounted profile fires admin requests.
      expect(profileRendered).not.toHaveBeenCalled();
    });

    it('cannot open a model page without support:read, which the Models tab needs', async () => {
      mockUseUser.mockReturnValue(delegate(['settings:manage']));

      await renderAt('/admin/models/example-text-1');

      expect(await screen.findByTestId('admin-missing-permission-state')).toHaveTextContent(
        'Missing permission: support:read'
      );
      expect(modelRendered).not.toHaveBeenCalled();
    });

    it.each([['support:read'], ['support:read', 'settings:manage']])(
      'opens a model page for a delegate holding %s',
      async (...permissions) => {
        mockUseUser.mockReturnValue(delegate(permissions));

        await renderAt('/admin/models/example-text-1');

        expect(await screen.findByTestId('model-page')).toBeInTheDocument();
        expect(screen.queryByTestId('admin-missing-permission-state')).toBeNull();
        expect(within(desktopSidebar()).getByTestId('admin-models-tab-btn')).toBeInTheDocument();
      }
    );
  });

  it('keeps the sidebar on a model page, with Models active', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });

    await renderAt('/admin/models/example-text-1');

    const layout = await screen.findByTestId('admin-layout');
    expect(within(layout).getByTestId('model-page')).toBeInTheDocument();
    expect(within(desktopSidebar()).getByTestId('admin-models-tab-btn')).toHaveAttribute('aria-current', 'page');
  });

  it('highlights no tab on a QA page, not even the stored one', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });

    await renderAt('/admin/qa');

    const layout = await screen.findByTestId('admin-layout');
    expect(within(layout).getByTestId('qa-page')).toBeInTheDocument();
    expect(within(desktopSidebar()).getByTestId('admin-dashboard-tab-btn')).not.toHaveAttribute('aria-current');
  });

  it('renders the console inside the shell for an admin', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });

    await renderAt('/admin');

    const layout = await screen.findByTestId('admin-layout');
    expect(layout).toHaveAttribute('data-admin-surface');
    expect(within(layout).getByTestId('console-page')).toBeInTheDocument();
    expect(within(desktopSidebar()).getByTestId('admin-dashboard-tab-btn')).toHaveAttribute('aria-current', 'page');
  });

  it('does not fetch the sidebar counts for a full admin who is impersonating', async () => {
    useAccessToken.setState({ impersonating: true });
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });
    await renderAt('/admin');
    await screen.findByTestId('admin-layout');
    expect(mockActionCounts).toHaveBeenCalled();
    expect(mockActionCounts).not.toHaveBeenCalledWith({ enabled: true });
  });

  it('keeps Modals and full-admin tabs available to an admin without delegated permissions', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, adminPermissions: [], tags: [] } });
    const router = await renderAt('/admin/users/0123456789abcdef01234567');
    await screen.findByTestId('profile-page');

    const sidebar = desktopSidebar();
    expect(within(sidebar).getByTestId('admin-users-tab-btn')).toBeInTheDocument();
    expect(within(sidebar).getByTestId('admin-dashboard-tab-btn')).toBeInTheDocument();
    fireEvent.click(within(sidebar).getByTestId('admin-modals-tab-btn'));

    await waitFor(() => expect(router.state.location.pathname).toBe('/admin'));
    expect(router.state.location.search).toEqual({ tab: 'modals' });
    expect(useAdminModal.getState().activeTab).toBe(AdminTab.Modals);
    expect(await screen.findByTestId('console-page')).toBeInTheDocument();
  });

  it('does not fetch the sidebar counts for a delegated admin', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', adminPermissions: ['settings:manage'], tags: [] } });
    await renderAt('/admin');
    await screen.findByTestId('admin-layout');
    expect(mockActionCounts).toHaveBeenLastCalledWith({ enabled: false });
  });

  it('badges the sidebar from the batched counts for a full admin', async () => {
    mockActionCounts.mockImplementation(() => ({ data: { moderationReview: 4, feedback: 0 } }));
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });
    await renderAt('/admin');
    await screen.findByTestId('admin-layout');
    expect(mockActionCounts).toHaveBeenLastCalledWith({ enabled: true });
    expect(within(desktopSidebar()).getByTestId('admin-sidebar-moderationReview-badge')).toHaveTextContent('4');
    expect(within(desktopSidebar()).queryByTestId('admin-sidebar-feedback-badge')).toBeNull();
  });

  it('refreshes the sidebar counts when the admin moves to another tab', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });
    await renderAt('/admin');
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    fireEvent.click(within(desktopSidebar()).getByTestId('admin-users-tab-btn'));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['admin', 'action-counts'] });
  });

  it('keeps the sidebar on a user profile, with Users active', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });

    await renderAt('/admin/users/0123456789abcdef01234567');

    const layout = await screen.findByTestId('admin-layout');
    expect(within(layout).getByTestId('profile-page')).toBeInTheDocument();
    expect(within(desktopSidebar()).getByTestId('admin-users-tab-btn')).toHaveAttribute('aria-current', 'page');
    expect(within(desktopSidebar()).getByTestId('admin-dashboard-tab-btn')).not.toHaveAttribute('aria-current');
  });

  it('leaves a profile for the console tab picked in the sidebar', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });
    const router = await renderAt('/admin/users/0123456789abcdef01234567');

    fireEvent.click(within(desktopSidebar()).getByTestId('admin-organizations-tab-btn'));

    await waitFor(() => expect(router.state.location.pathname).toBe('/admin'));
    expect(router.state.location.search).toEqual({ tab: 'organizations' });
    expect(useAdminModal.getState().activeTab).toBe(AdminTab.Organizations);
  });

  it('only marks the shell root as the admin surface', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });

    await renderAt('/admin');
    fireEvent.click(await screen.findByTestId('admin-mobile-menu-btn'));

    // The phone drawer renders in place, so it is styled by the same scope.
    const surfaces = document.querySelectorAll('[data-admin-surface]');
    expect(surfaces).toHaveLength(1);
    expect(surfaces[0]).toContainElement(screen.getByTestId('admin-sidebar-close-btn'));
  });
});

describe('isAdminUserProfilePath', () => {
  it('matches only user profile paths', () => {
    expect(isAdminUserProfilePath('/admin/users/abc')).toBe(true);
    expect(isAdminUserProfilePath('/admin')).toBe(false);
    expect(isAdminUserProfilePath('/admin/users')).toBe(false);
  });
});

describe('isAdminModelsDetailPath', () => {
  it('matches model detail and run pages, not the console', () => {
    expect(isAdminModelsDetailPath('/admin/models/example-text-1')).toBe(true);
    expect(isAdminModelsDetailPath('/admin/models/runs/run-1')).toBe(true);
    expect(isAdminModelsDetailPath('/admin')).toBe(false);
  });
});

describe('isAdminSubscriptionDetailPath', () => {
  it('matches only subscription detail paths', () => {
    expect(isAdminSubscriptionDetailPath('/admin/subscriptions/abc')).toBe(true);
    expect(isAdminSubscriptionDetailPath('/admin/subscriptions/by-stripe/sub_1')).toBe(true);
    expect(isAdminSubscriptionDetailPath('/admin')).toBe(false);
    expect(isAdminSubscriptionDetailPath('/admin/users/abc')).toBe(false);
  });
});

describe('AdminLayoutRoute contributed pages', () => {
  const PAGE_PATH = '/admin/ext/example';
  const adminPages: ContributedAdminPage[] = [
    { path: PAGE_PATH, adminPage: { section: 'platform', label: 'Example page', testId: 'ext-example-link' } },
  ];
  const everyPermission = ['settings:manage', 'support:read', 'credits:adjust', 'users:moderate'];

  const renderWithPages = async (path: string, pages: readonly ContributedAdminPage[] = adminPages) => {
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const layoutRoute = createRoute({
      getParentRoute: () => rootRoute,
      id: 'admin-layout',
      component: () => <AdminLayoutRoute fallback={<div>loading</div>} adminPages={pages} />,
    });
    const consoleRoute = createRoute({
      getParentRoute: () => layoutRoute,
      path: '/admin',
      component: () => <div data-testid="console-page">console</div>,
    });
    const contributedRoutes = pages.map(page =>
      createRoute({
        getParentRoute: () => layoutRoute,
        path: page.path,
        component: () => {
          contributedRendered();
          return <div data-testid="contributed-page">contributed</div>;
        },
      })
    );
    const router = createRouter({
      routeTree: rootRoute.addChildren([layoutRoute.addChildren([consoleRoute, ...contributedRoutes])]),
      history: createMemoryHistory({ initialEntries: [path] }),
    });
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <CssVarsProvider theme={theme}>
            <RouterProvider router={router} />
          </CssVarsProvider>
        </QueryClientProvider>
      );
    });
    return router;
  };

  const currentLinks = (sidebar: HTMLElement) =>
    within(sidebar)
      .getAllByRole('link')
      .filter(link => link.getAttribute('aria-current') === 'page');

  beforeEach(() => {
    queryClient = new QueryClient();
    mockActionCounts.mockImplementation(() => ({ data: undefined }));
    window.localStorage.clear();
    useAdminModal.setState({ activeTab: AdminTab.Dashboard });
  });

  afterEach(() => {
    vi.clearAllMocks();
    useAccessToken.setState({ impersonating: false });
  });

  describe('for a full admin', () => {
    beforeEach(() => {
      mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: true, tags: [] } });
    });

    it('renders the page inside the shell, behind the sidebar', async () => {
      await renderWithPages(PAGE_PATH);

      const layout = await screen.findByTestId('admin-layout');
      expect(within(layout).getByTestId('contributed-page')).toBeInTheDocument();
      expect(screen.queryByTestId('admin-missing-permission-state')).toBeNull();
      expect(within(desktopSidebar()).getByTestId('ext-example-link')).toHaveTextContent('Example page');
    });

    it('marks the page current in the sidebar and no tab, not even the stored one', async () => {
      useAdminModal.setState({ activeTab: AdminTab.Users });

      await renderWithPages(PAGE_PATH);
      await screen.findByTestId('contributed-page');

      const sidebar = desktopSidebar();
      expect(currentLinks(sidebar)).toEqual([within(sidebar).getByTestId('ext-example-link')]);
      expect(within(sidebar).getByTestId('admin-users-tab-btn')).not.toHaveAttribute('aria-current');
    });

    it('opens the page from the sidebar, and a tab from the page', async () => {
      const router = await renderWithPages('/admin');
      await screen.findByTestId('console-page');

      // The Platform section is long, so the page sits behind its More row until the admin opens it.
      fireEvent.click(within(desktopSidebar()).getByTestId('admin-sidebar-more-platform-btn'));
      fireEvent.click(within(desktopSidebar()).getByTestId('ext-example-link'));

      expect(await screen.findByTestId('contributed-page')).toBeInTheDocument();
      expect(router.state.location.pathname).toBe(PAGE_PATH);

      fireEvent.click(within(desktopSidebar()).getByTestId('admin-organizations-tab-btn'));

      await waitFor(() => expect(router.state.location.pathname).toBe('/admin'));
      expect(router.state.location.search).toEqual({ tab: 'organizations' });
      expect(useAdminModal.getState().activeTab).toBe(AdminTab.Organizations);
      expect(await screen.findByTestId('console-page')).toBeInTheDocument();
      expect(currentLinks(desktopSidebar())).toEqual([
        within(desktopSidebar()).getByTestId('admin-organizations-tab-btn'),
      ]);
    });

    it('lists the page in the phone drawer and closes the drawer when it is picked', async () => {
      const router = await renderWithPages('/admin');
      await screen.findByTestId('console-page');

      fireEvent.click(screen.getByTestId('admin-mobile-menu-btn'));
      const drawer = within(screen.getByTestId('admin-sidebar-close-btn').closest('nav') as HTMLElement);
      fireEvent.click(drawer.getByTestId('admin-sidebar-more-platform-btn'));
      fireEvent.click(drawer.getByTestId('ext-example-link'));

      await waitFor(() => expect(router.state.location.pathname).toBe(PAGE_PATH));
      expect(screen.queryByTestId('admin-sidebar-close-btn')).toBeNull();
    });

    it('lists the page on the collapsed rail', async () => {
      window.localStorage.setItem('admin-sidebar-collapsed', 'true');
      await renderWithPages('/admin');
      await screen.findByTestId('console-page');

      fireEvent.click(within(desktopSidebar()).getByTestId('admin-sidebar-rail-platform-btn'));

      expect(screen.getByRole('menuitem', { name: 'Example page' })).toBeInTheDocument();
    });

    it('lists no page when none is contributed', async () => {
      await renderWithPages('/admin', []);
      await screen.findByTestId('console-page');

      expect(within(desktopSidebar()).queryByTestId('ext-example-link')).toBeNull();
      expect(within(desktopSidebar()).getByTestId('admin-dashboard-tab-btn')).toHaveAttribute('aria-current', 'page');
    });
  });

  describe('for a delegated admin', () => {
    const delegate = (adminPermissions: string[]) => ({
      currentUser: { id: 'u1', name: 'Dee', isAdmin: false, adminPermissions, tags: [] },
    });

    it.each([['settings:manage'], everyPermission])(
      'denies the page, never rendering it, whatever they hold (%s)',
      async (...permissions) => {
        mockUseUser.mockReturnValue(delegate(permissions.flat()));

        const router = await renderWithPages(PAGE_PATH);

        const state = await screen.findByTestId('admin-missing-permission-state');
        expect(state).toHaveTextContent('Full admin access required');
        expect(router.state.location.pathname).toBe(PAGE_PATH);
        expect(screen.queryByTestId('contributed-page')).toBeNull();
        expect(contributedRendered).not.toHaveBeenCalled();
      }
    );

    it.each([['/ADMIN/EXT/example'], ['/admin/ext/example/'], ['/Admin/Ext/Example']])(
      'denies the page at %s, in whatever case or form the router matches it',
      async path => {
        mockUseUser.mockReturnValue(delegate(everyPermission));

        await renderWithPages(path);
        await screen.findByTestId('admin-layout');

        expect(screen.queryByTestId('contributed-page')).toBeNull();
        expect(contributedRendered).not.toHaveBeenCalled();
        expect(screen.getByTestId('admin-missing-permission-state')).toBeInTheDocument();
      }
    );

    it('keeps the page out of the sidebar', async () => {
      mockUseUser.mockReturnValue(delegate(['settings:manage']));
      await renderWithPages('/admin');
      await screen.findByTestId('console-page');

      expect(within(desktopSidebar()).queryByTestId('ext-example-link')).toBeNull();
      expect(within(desktopSidebar()).queryByText('Example page')).toBeNull();
    });

    it('never renders the page while navigating to it from the console', async () => {
      mockUseUser.mockReturnValue(delegate(['settings:manage']));
      const router = await renderWithPages('/admin');
      await screen.findByTestId('console-page');

      await act(async () => {
        await router.navigate({ href: PAGE_PATH });
      });

      expect(await screen.findByTestId('admin-missing-permission-state')).toBeInTheDocument();
      expect(contributedRendered).not.toHaveBeenCalled();
    });

    it('can leave the denied page for a tab they may open', async () => {
      mockUseUser.mockReturnValue(delegate(['settings:manage']));
      const router = await renderWithPages(PAGE_PATH);
      await screen.findByTestId('admin-missing-permission-state');
      expect(currentLinks(desktopSidebar())).toEqual([]);

      fireEvent.click(within(desktopSidebar()).getByTestId('admin-modals-tab-btn'));

      await waitFor(() => expect(router.state.location.pathname).toBe('/admin'));
      expect(router.state.location.search).toEqual({ tab: 'modals' });
      expect(await screen.findByTestId('console-page')).toBeInTheDocument();
      expect(contributedRendered).not.toHaveBeenCalled();
    });
  });

  it('sends a non-admin on a contributed page to /new without rendering the shell or the page', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'u1', isAdmin: false, tags: [] } });
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const layoutRoute = createRoute({
      getParentRoute: () => rootRoute,
      id: 'admin-layout',
      component: () => <AdminLayoutRoute fallback={<div>loading</div>} adminPages={adminPages} />,
    });
    const pageRoute = createRoute({
      getParentRoute: () => layoutRoute,
      path: PAGE_PATH,
      component: () => {
        contributedRendered();
        return <div data-testid="contributed-page">contributed</div>;
      },
    });
    const newRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/new',
      component: () => <div data-testid="new-page">new</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([layoutRoute.addChildren([pageRoute]), newRoute]),
      history: createMemoryHistory({ initialEntries: [PAGE_PATH] }),
    });
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <CssVarsProvider theme={theme}>
            <RouterProvider router={router} />
          </CssVarsProvider>
        </QueryClientProvider>
      );
    });

    await waitFor(() => expect(router.state.location.pathname).toBe('/new'));
    expect(screen.queryByTestId('admin-layout')).toBeNull();
    expect(contributedRendered).not.toHaveBeenCalled();
  });
});
