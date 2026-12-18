import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useUser } from '@client/app/contexts/UserContext';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  isNotFound,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import {
  adminRoute,
  adminSubscriptionByStripeIdRoute,
  adminSubscriptionDetailRoute,
  adminUserProfileRoute,
  billingRoute,
  feedbackRollupRoute,
  dataLakesRoute,
  integrationsRoute,
  legacyQaRunRoute,
  legacyQaSegmentlessRoutes,
  legacyQaTestRoute,
  statusHistoryRoute,
  statusIncidentRoute,
  statusProductRoute,
  statusSplatRoute,
  newRoute,
  notebooksIndexRoute,
  oauthLogoutRoute,
  router,
  studioRoute,
  subscriptionsIndexRoute,
} from './router';
import { AuditLogFiltersSchema } from '@bike4mind/common';
import { defaultFeedbackRollupWindow } from './utils/feedbackRollupWindow';

// The consent guard bootstraps a session over the network; the redirect tests below are about what
// adminRoute does after it, so it passes here.
vi.mock('./utils/consentGuard', () => ({ enforceConsentRedirect: async () => undefined }));

// Pass-through, so a test can stub one bootstrap without changing the guards the other tests run.
vi.mock('./utils/sessionBootstrap', async importOriginal => {
  const actual = await importOriginal<typeof import('./utils/sessionBootstrap')>();
  return { ...actual, bootstrapSession: vi.fn(actual.bootstrapSession) };
});
vi.mock('./routes/oauth/logout', () => ({ default: () => <div data-testid="oauth-logout-page-stub" /> }));

// Hoisted: router.tsx calls startPageBeacon() while it is being imported.
const pageBeacon = vi.hoisted(() => ({ startPageBeacon: vi.fn(), beaconPage: vi.fn() }));
vi.mock('./utils/pageBeacon', () => pageBeacon);

// A stand-in, so a test can see the root mount it; the hook is tested in useQuestPageVisits.test.tsx.
vi.mock('./hooks/useQuestPageVisits', () => ({ QuestPageVisits: () => <div data-testid="quest-page-visits" /> }));

describe('page beacon wiring', () => {
  it('notes the landing at bootstrap, then reports each page the router settles on', () => {
    expect(pageBeacon.startPageBeacon).toHaveBeenCalledOnce();
    expect(pageBeacon.beaconPage).not.toHaveBeenCalled();

    router.emit({
      type: 'onResolved',
      toLocation: router.latestLocation,
      pathChanged: true,
      hrefChanged: true,
      hashChanged: false,
    });

    expect(pageBeacon.beaconPage).toHaveBeenCalledOnce();
  });
});

describe('adminRoute validateSearch', () => {
  const validate = (search: Record<string, unknown>) => adminRoute.options.validateSearch(search);

  it("keeps the console-wide params and every tab's registered params", () => {
    expect(
      validate({
        emergency_access: 'true',
        tab: 'audit-log',
        feedbackId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
        category: 'credits',
        entryId: 'cccccccccccccccccccccccc',
        section: 'security',
        q: 'slack',
      })
    ).toEqual({
      emergency_access: 'true',
      tab: 'audit-log',
      feedbackId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      category: 'credits',
      entryId: 'cccccccccccccccccccccccc',
      section: 'security',
      q: 'slack',
    });
  });

  it('declares every Audit Log filter key', () => {
    const declared = Object.keys(validate({}));
    expect(declared).toEqual(expect.arrayContaining([...Object.keys(AuditLogFiltersSchema.shape), 'entryId']));
  });

  // TanStack's default parser JSON-decodes values, so ?targetId=123 arrives as a number.
  it('coerces non-string values to strings and drops empty ones', () => {
    expect(validate({ targetId: 123, q: '', tab: undefined })).toEqual({ targetId: '123' });
  });

  it('does not declare unregistered params', () => {
    expect(validate({ tab: 'users', redirectTo: '/x' })).not.toHaveProperty('redirectTo');
  });
});

// validateSearch is what makes a bare /feedback/rollup URL load at all (see the route's own
// comment) - rollup.test.tsx mocks '@client/app/router' wholesale, so this is the only place the
// fallback branches actually run.
describe('oauthLogoutRoute (RP-Initiated Logout)', () => {
  it('renders outside the notebook layout', () => {
    const ids = router.matchRoutes('/oauth/logout', {}).map(m => m.routeId);
    expect(ids).toContain('/oauth/logout');
    expect(ids).not.toContain('/layout');
  });

  it('keeps the four logout params as strings and drops anything else', () => {
    expect(
      oauthLogoutRoute.options.validateSearch({
        client_id: 'b4m_example_rp_00000000',
        post_logout_redirect_uri: 'https://rp.example.test/signed-out',
        state: 's1',
        id_token_hint: 'a.b.c',
        redirect_uri: 'https://evil.example.test/',
      })
    ).toEqual({
      client_id: 'b4m_example_rp_00000000',
      post_logout_redirect_uri: 'https://rp.example.test/signed-out',
      state: 's1',
      id_token_hint: 'a.b.c',
    });
    expect(oauthLogoutRoute.options.validateSearch({ client_id: 42 })).toEqual({
      client_id: '42',
      post_logout_redirect_uri: undefined,
      state: undefined,
      id_token_hint: undefined,
    });
  });

  it('restores the session before the page loads, without the consent redirect', async () => {
    const { bootstrapSession } = await import('./utils/sessionBootstrap');
    vi.mocked(bootstrapSession).mockResolvedValueOnce(undefined);
    const beforeLoad = oauthLogoutRoute.options.beforeLoad as unknown as () => Promise<void>;
    await beforeLoad();
    expect(bootstrapSession).toHaveBeenCalled();
  });

  it('lazy-loads the logout page', async () => {
    const Page = oauthLogoutRoute.options.component as unknown as () => JSX.Element;
    render(<Page />);
    expect(await screen.findByTestId('oauth-logout-page-stub')).toBeTruthy();
  });
});

describe('feedbackRollupRoute validateSearch', () => {
  it('fills both bounds from the default window when the search is empty', () => {
    const fallback = defaultFeedbackRollupWindow();
    const result = feedbackRollupRoute.options.validateSearch({});

    expect(result.from).toBe(fallback.from);
    expect(result.to).toBe(fallback.to);
  });

  it('fills both bounds from the default window when the search carries garbage', () => {
    const fallback = defaultFeedbackRollupWindow();
    const result = feedbackRollupRoute.options.validateSearch({ from: 123, to: '' });

    expect(result.from).toBe(fallback.from);
    expect(result.to).toBe(fallback.to);
  });

  it('keeps a valid caller-supplied window instead of the default', () => {
    const result = feedbackRollupRoute.options.validateSearch({
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-02-01T00:00:00.000Z',
    });

    expect(result).toEqual({ from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' });
  });
});

describe('Data Lake article deep link keeps ?passage=', () => {
  const search = { article: 'f1', passage: 'some cited text' };

  it('survives /data-lakes validateSearch', () => {
    expect(dataLakesRoute.options.validateSearch?.(search)).toEqual(search);
  });

  it('survives /new validateSearch', () => {
    expect(newRoute.options.validateSearch?.(search)).toMatchObject(search);
  });

  it('is forwarded by the /data-lakes redirect to /new', () => {
    let thrown: unknown;
    try {
      (dataLakesRoute.options.beforeLoad as (ctx: unknown) => void)({ search });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toMatchObject({ options: { to: '/new', search } });
  });

  it('omits passage from the redirect when there is none', () => {
    let thrown: unknown;
    try {
      (dataLakesRoute.options.beforeLoad as (ctx: unknown) => void)({ search: { article: 'f1' } });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toMatchObject({ options: { to: '/new', search: { article: 'f1' } } });
  });
});

describe('QA status routes', () => {
  const chain = (path: string) => router.matchRoutes(path, {}).map(m => m.routeId);

  it.each(['/admin/qa', '/admin/qa/runs/abc', '/admin/qa/tests/a%2Fb'])('%s renders in the admin layout', path => {
    const ids = chain(path);
    expect(ids).toContain('/admin-layout');
    expect(ids).not.toContain('/layout');
  });

  it('keeps regular app pages inside the notebook layout', () => {
    expect(chain('/new')).toContain('/layout');
  });
});

describe('legacy /status redirects', () => {
  const run = (route: { options: { beforeLoad?: unknown } }, ctx: Record<string, unknown>) => {
    try {
      (route.options.beforeLoad as (c: unknown) => void)(ctx);
    } catch (e) {
      return (e as { options: Record<string, unknown> }).options;
    }
    throw new Error('did not redirect');
  };
  const key = 'notebook.spec.ts > saves (100% ok)/x?y#z';

  it('sends /status with QA search keys to /admin/qa with the search kept', () => {
    const search = { product: 'x', range: '7d' };
    expect(run(statusSplatRoute, { search, location: { href: '/status?product=x&range=7d' } })).toMatchObject({
      to: '/admin/qa',
      search,
      replace: true,
    });
  });

  it('renders bare /status as the status page instead of redirecting', () => {
    const context = { search: {}, location: { href: '/status' } };
    expect((statusSplatRoute.options.beforeLoad as (c: unknown) => unknown)(context)).toBeUndefined();
    expect(router.matchRoutes('/status', {}).at(-1)?.routeId).toBe('/status/$');
  });

  it('sends /status/runs/<id> to the admin run page with params and search kept', () => {
    expect(run(legacyQaRunRoute, { params: { id: 'r1' }, search: { product: 'x' } })).toMatchObject({
      to: '/admin/qa/runs/$id',
      params: { id: 'r1' },
      search: true,
      replace: true,
    });
  });

  it('sends /status/tests/<key> to the admin test page', () => {
    expect(run(legacyQaTestRoute, { params: { testKey: key }, search: {} })).toMatchObject({
      to: '/admin/qa/tests/$testKey',
      params: { testKey: key },
      search: true,
      replace: true,
    });
  });

  it.each(legacyQaSegmentlessRoutes.map(route => [route.path, route] as const))(
    'sends %s with no segment to /admin/qa',
    (_path, route) => {
      expect(run(route, {})).toMatchObject({ to: '/admin/qa', replace: true });
    }
  );

  it('matches the old URLs and decodes the test key from one segment', () => {
    const m = router.matchRoutes(`/status/tests/${encodeURIComponent(key)}`, {});
    expect(m.at(-1)).toMatchObject({ routeId: '/status/tests/$testKey', params: { testKey: key } });
    expect(router.matchRoutes('/status/runs/abc', {}).at(-1)?.routeId).toBe('/status/runs/$id');
    expect(router.matchRoutes('/status/runs', {}).at(-1)?.routeId).toBe('/status/runs');
    expect(router.matchRoutes('/status/', {}).at(-1)?.routeId).toBe('/status/$');
  });

  it('round-trips a test key through the redirect target', () => {
    const { pathname } = router.buildLocation({ to: '/admin/qa/tests/$testKey', params: { testKey: key } });
    expect(router.matchRoutes(pathname, {}).at(-1)).toMatchObject({ params: { testKey: key } });
  });
});

describe('Studio route', () => {
  const studioMatch = (pathname: string) =>
    router.matchRoutes(pathname, {}).find(match => match.routeId.endsWith('/studio/$modality'));

  it('renders /studio/video inside the notebook layout', () => {
    const ids = router.matchRoutes('/studio/video', {}).map(match => match.routeId);
    expect(ids).toContain('/layout');
    expect(studioMatch('/studio/video')).toMatchObject({ params: { modality: 'video' } });
    expect(studioMatch('/studio/video')?.paramsError).toBeUndefined();
  });

  it('parses the Create v2 Image medium; its page decides whether the flag lets it through', () => {
    expect(studioMatch('/studio/image')).toMatchObject({ params: { modality: 'image' } });
    expect(studioMatch('/studio/image')?.paramsError).toBeUndefined();
  });

  it.each(['productions', 'library'])('routes /studio/%s to its own area, not the medium param', area => {
    const ids = router.matchRoutes(`/studio/${area}`, {}).map(match => match.routeId);
    expect(ids.some(id => id.endsWith(`/studio/${area}`))).toBe(true);
    expect(studioMatch(`/studio/${area}`)).toBeUndefined();
  });

  it('treats an unknown modality as not found', () => {
    expect(isNotFound(studioMatch('/studio/hologram')?.paramsError)).toBe(true);
  });

  // The assertion above only sees the match's paramsError. This renders the route with its own params wiring
  // (studioRoute.options.params) to pin what the user gets: the not-found page, not the error boundary. The tree
  // is rebuilt here rather than through the app router because the notebook layout's auth guard redirects to
  // /login before the 404 is reached.
  it('renders the not-found page, not the error boundary, for an unknown modality', async () => {
    const root = createRootRoute({
      component: () => <Outlet />,
      notFoundComponent: () => <div data-testid="probe-not-found" />,
      errorComponent: () => <div data-testid="probe-error" />,
    });
    const route = createRoute({
      getParentRoute: () => root,
      path: '/studio/$modality',
      params: studioRoute.options.params,
      component: () => <div data-testid="probe-studio" />,
    });
    const probe = createRouter({
      routeTree: root.addChildren([route]),
      history: createMemoryHistory({ initialEntries: ['/studio/hologram'] }),
    });

    render(<RouterProvider router={probe} />);

    expect(await screen.findByTestId('probe-not-found')).toBeInTheDocument();
    expect(screen.queryByTestId('probe-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('probe-studio')).not.toBeInTheDocument();
  });
});

describe('billingRoute forwards /billing/<view> to the modal deep link', () => {
  const forwardOf = (view: string) => {
    try {
      (billingRoute.options.beforeLoad as (ctx: unknown) => unknown)({ params: { view } });
    } catch (thrown) {
      return (thrown as { options: { href?: string; replace?: boolean } }).options;
    }
    throw new Error('expected beforeLoad to redirect');
  };

  it.each([
    ['credits', '/new?billing=credits'],
    ['plans', '/new?billing=plans'],
    ['bogus', '/new'],
  ])('/billing/%s -> %s', (view, href) => {
    expect(forwardOf(view)).toMatchObject({ href, replace: true });
  });
});

describe('guessed index URLs redirect instead of 404ing', () => {
  const redirectOf = (route: { options: { beforeLoad?: unknown } }) => {
    try {
      (route.options.beforeLoad as (ctx: unknown) => unknown)({});
    } catch (thrown) {
      return (thrown as { options: { to?: string; href?: string; replace?: boolean } }).options;
    }
    throw new Error('expected beforeLoad to redirect');
  };

  it('/notebooks -> the app home', () => {
    expect(redirectOf(notebooksIndexRoute)).toMatchObject({ to: '/', replace: true });
  });

  it('/subscriptions -> the plans modal', () => {
    expect(redirectOf(subscriptionsIndexRoute)).toMatchObject({ href: '/new?billing=plans', replace: true });
  });

  it.each(['/notebooks', '/subscriptions'])('%s matches its redirect route, not the 404', path => {
    const ids = router.matchRoutes(path).map(m => m.routeId);
    expect(ids.some(id => id.endsWith(path))).toBe(true);
  });
});

// The page's analytics entry point. Only the known sources survive, so a hand-edited or stale
// ?source= reads as a direct visit rather than landing an arbitrary string in the event.
describe('integrationsRoute validateSearch', () => {
  it.each(['profile_menu', 'profile_tab_link', 'direct'])('keeps %s', source => {
    expect(integrationsRoute.options.validateSearch?.({ source })).toEqual({ source });
  });

  it.each([{}, { source: 'newsletter' }, { source: 42 }, { source: ['profile_menu'] }])('drops %o', search => {
    expect(integrationsRoute.options.validateSearch?.(search)).toEqual({ source: undefined });
  });
});

describe('admin layout', () => {
  it('mounts the console and the user profile under one layout route', () => {
    const consoleParent = adminRoute.options.getParentRoute();
    expect(adminUserProfileRoute.options.getParentRoute()).toBe(consoleParent);
    expect(consoleParent.id).toBe('/admin-layout');
    expect(adminRoute.fullPath).toBe('/admin');
    expect(adminUserProfileRoute.fullPath).toBe('/admin/users/$userId');
  });
});

describe('admin user profile route', () => {
  const USER_ID = '0123456789abcdef01234567';
  const adminBeforeLoad = (search: Record<string, unknown>) =>
    (adminRoute.options.beforeLoad as (ctx: unknown) => Promise<unknown>)({
      location: { pathname: '/admin', searchStr: '', hash: '' },
      search,
    });

  it('redirects an old /admin?userId= link to /admin/users/$userId', async () => {
    const thrown: unknown = await adminBeforeLoad(adminRoute.options.validateSearch({ userId: USER_ID })).catch(
      (error: unknown) => error
    );
    expect((thrown as { options: unknown }).options).toMatchObject({
      to: '/admin/users/$userId',
      params: { userId: USER_ID },
      replace: true,
    });
  });

  it('leaves /admin alone without a valid userId', async () => {
    await expect(adminBeforeLoad(adminRoute.options.validateSearch({ tab: 'users' }))).resolves.toBeUndefined();
    await expect(
      adminBeforeLoad(adminRoute.options.validateSearch({ userId: '../organizations' }))
    ).resolves.toBeUndefined();
  });

  it('deep-links a tab through ?tab=', () => {
    const validate = (search: Record<string, unknown>) => adminUserProfileRoute.options.validateSearch(search);
    expect(validate({ tab: 'admin' })).toEqual({ tab: 'admin' });
    expect({ tab: 'nope', ...validate({ tab: 'nope' }) }.tab).toBeUndefined();
  });
});

describe('admin subscription detail routes', () => {
  it('mounts both under the admin layout', () => {
    const layout = adminRoute.options.getParentRoute();
    expect(adminSubscriptionDetailRoute.options.getParentRoute()).toBe(layout);
    expect(adminSubscriptionByStripeIdRoute.options.getParentRoute()).toBe(layout);
    expect(adminSubscriptionDetailRoute.fullPath).toBe('/admin/subscriptions/$subscriptionId');
    expect(adminSubscriptionByStripeIdRoute.fullPath).toBe('/admin/subscriptions/by-stripe/$stripeSubscriptionId');
  });

  it('deep-links a tab through ?tab=', () => {
    const validate = (search: Record<string, unknown>) => adminSubscriptionDetailRoute.options.validateSearch(search);
    expect(validate({ tab: 'admin' })).toEqual({ tab: 'admin' });
    expect(validate({ tab: 'overview' })).toEqual({ tab: undefined });
    expect(validate({ tab: 'nope' })).toEqual({ tab: undefined });
  });

  it('matches the static by-stripe path before the $subscriptionId param', () => {
    const match = (pathname: string) => router.getMatchedRoutes(pathname)[2]?.id;
    expect(match('/admin/subscriptions/by-stripe/sub_123')).toBe(adminSubscriptionByStripeIdRoute.id);
    expect(match('/admin/subscriptions/0123456789abcdef01234567')).toBe(adminSubscriptionDetailRoute.id);
  });
});

describe('root route deletion-pending gate', () => {
  // The app root's own component over a stub child, so the child stands in for any route outside ProviderBundle.
  const mountAt = (path: string) => {
    const root = createRootRoute({ component: router.routeTree.options.component });
    const route = createRoute({ getParentRoute: () => root, path, component: () => <div data-testid="probe-page" /> });
    const probe = createRouter({
      routeTree: root.addChildren([route]),
      history: createMemoryHistory({ initialEntries: [path] }),
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={probe} />
      </QueryClientProvider>
    );
  };

  afterEach(() => useUser.setState({ currentUser: null }));

  it('shows only the cancel screen on a root-level route for a deletion-pending user', async () => {
    useUser.setState({ currentUser: { id: 'u1', deletion: { scheduledFor: '2030-01-01T00:00:00.000Z' } } as never });
    mountAt('/accept-policies');

    expect(await screen.findByTestId('account-deletion-pending-screen')).toBeInTheDocument();
    expect(screen.queryByTestId('probe-page')).not.toBeInTheDocument();
  });

  it('renders the route for a user with no pending deletion', async () => {
    useUser.setState({ currentUser: { id: 'u1' } as never });
    mountAt('/accept-policies');

    expect(await screen.findByTestId('probe-page')).toBeInTheDocument();
    expect(screen.queryByTestId('account-deletion-pending-screen')).not.toBeInTheDocument();
  });

  it('mounts the Rounds page visits at the root, so a page outside the app shell counts too', async () => {
    useUser.setState({ currentUser: { id: 'u1' } as never });
    mountAt('/accept-policies');

    expect(await screen.findByTestId('quest-page-visits')).toBeInTheDocument();
  });
});

describe('public status routes', () => {
  const last = (path: string) => router.matchRoutes(path, {}).at(-1);
  const ids = (path: string) => router.matchRoutes(path, {}).map(m => m.routeId);

  it.each([
    ['/status', '/status/$'],
    ['/status/history', '/status/history'],
    ['/status/incidents/k3v9q2m7xa', '/status/incidents/$id'],
    ['/status/nope', '/status/$'],
    ['/status/history/extra', '/status/$'],
    ['/status/runs/abc', '/status/runs/$id'],
    ['/status/tests/a', '/status/tests/$testKey'],
  ])('%s matches %s directly under the root, with no layout or guard', (path, routeId) => {
    expect(last(path)?.routeId).toBe(routeId);
    expect(ids(path)).not.toContain('/layout');
    expect(ids(path)).not.toContain('/admin-layout');
  });

  it.each(['/status', '/status/history', '/status/incidents/k3v9q2m7xa', '/status/nope'])(
    '%s has no route above it that guards on sign-in or consent',
    path => {
      const matches = router.matchRoutes(path, {});
      expect(matches.map(m => m.routeId)).toEqual(['__root__', matches.at(-1)?.routeId]);
    }
  );

  it('passes the incident id as a param', () => {
    expect(last('/status/incidents/k3v9q2m7xa')).toMatchObject({ params: { id: 'k3v9q2m7xa' } });
  });

  describe('redirect table', () => {
    type Guarded = { options: { beforeLoad?: unknown } };
    // The window stays on another page: the guards must read the navigation target, not the address bar.
    const redirectOf = (route: Guarded, href: string, extra: { preload?: boolean } = {}) => {
      const url = new URL(href, 'http://localhost');
      const search = Object.fromEntries(url.searchParams);
      try {
        const result = (route.options.beforeLoad as (c: unknown) => unknown)({
          search,
          preload: extra.preload ?? false,
          location: { href },
        });
        return result === undefined ? null : 'held';
      } catch (e) {
        return (e as { options: { to: string } }).options.to;
      }
    };
    const guardFor = (path: string) => {
      const id = router.matchRoutes(path, {}).at(-1)!.routeId;
      return [statusSplatRoute, statusHistoryRoute, statusIncidentRoute, statusProductRoute].find(r => r.id === id)!;
    };

    beforeEach(() => {
      window.history.replaceState(null, '', '/new');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      window.history.replaceState(null, '', '/');
    });

    it.each([
      ['/status', null],
      ['/status?product=x', '/admin/qa'],
      ['/status/history', null],
      ['/status/incidents/k3v9q2m7xa', null],
      ['/status/products/example-app', null],
      ['/status/runs/a/b', '/admin/qa'],
      ['/status/nope', null],
    ] as const)('%s goes to %s', (href, to) => {
      expect(redirectOf(guardFor(new URL(href, 'http://localhost').pathname), href)).toBe(to);
    });

    it.each(['/status/runs', '/status/tests'])('sends %s with no segment to /admin/qa', path => {
      expect(last(path)?.routeId).toBe(path);
    });

    describe('with an external status site', () => {
      const replace = vi.fn();
      beforeEach(() => {
        replace.mockClear();
        vi.stubEnv('NEXT_PUBLIC_STATUS_PAGE_URL', 'https://status.example.com');
        vi.stubGlobal('location', { ...window.location, host: 'app.example.com', replace });
      });

      it.each([
        ['/status', 'https://status.example.com/'],
        ['/status/history', 'https://status.example.com/history'],
        ['/status/incidents/k3v9q2m7xa', 'https://status.example.com/incidents/k3v9q2m7xa'],
        ['/status/nope', 'https://status.example.com/'],
      ])('a client-side navigation to %s lands on %s', (href, expected) => {
        expect(redirectOf(guardFor(href), href)).toBe('held');
        expect(replace).toHaveBeenCalledWith(expected);
      });

      it('takes the QA redirect for /status?product=... instead of leaving', () => {
        expect(redirectOf(statusSplatRoute, '/status?product=a')).toBe('/admin/qa');
        expect(replace).not.toHaveBeenCalled();
      });

      it('does not leave during a preload', () => {
        expect(redirectOf(statusHistoryRoute, '/status/history', { preload: true })).toBeNull();
        expect(replace).not.toHaveBeenCalled();
      });
    });
  });
});
