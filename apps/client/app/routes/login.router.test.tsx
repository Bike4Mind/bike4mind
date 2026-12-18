import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { clearClientCaches } from '@client/app/utils/clearClientCaches';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { Box } from '@mui/joy';
import userEvent from '@testing-library/user-event';
import {
  Outlet,
  RouterProvider,
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
  useRouterState,
} from '@tanstack/react-router';
import { AxiosError, type AxiosAdapter, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { getThemeConfig } from '@client/app/utils/themes';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { resetRefreshCoordinator } from '@client/app/utils/refreshCoordinator';
import { bootstrapSession, resetSessionBootstrap } from '@client/app/utils/sessionBootstrap';
import LoginPage from './login';

const mocks = vi.hoisted(() => ({
  verifyOTC: vi.fn(),
  mfa: { options: null as { onComplete: (result: { user: Record<string, unknown> }) => void } | null },
}));

// The real MultiStepLogin renders here. Only its network and data hooks are replaced.
vi.mock('@client/app/hooks/data/auth', () => ({
  useSignupBotFields: () => ({ botFields: { formToken: 'tok', formExtra: '' }, honeypotProps: {} }),
  useSendOTC: () => ({ mutateAsync: vi.fn().mockResolvedValue({ pendingToken: 'ptok' }), isPending: false }),
  useVerifyOTC: () => ({ mutateAsync: mocks.verifyOTC, isPending: false }),
  useStartOAuthSignIn: () => vi.fn(),
}));
vi.mock('@client/app/hooks/useMfaChallenge', () => ({
  useMfaChallenge: (options: NonNullable<typeof mocks.mfa.options>) => {
    mocks.mfa.options = options;
    return { begin: vi.fn(), modalProps: { open: false } };
  },
}));
vi.mock('@client/app/components/common/MFAModal', () => ({ default: () => null }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: vi.fn() }) }));
vi.mock('@client/app/hooks/useCommonStyles', () => ({
  useCommonStyles: () => ({ inputStyles: {}, dividerStyles: {} }),
}));
vi.mock('@client/app/hooks/useGetLogo', () => ({ default: () => '/logo.png' }));
vi.mock('@client/app/premium-generated/premiumNavItems.generated', () => ({ premiumNavItems: [] }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  Trans: ({ i18nKey }: { i18nKey?: string }) => i18nKey ?? null,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }));
vi.mock('@client/app/hooks/data/settings', () => ({
  usePublicConfig: () => ({ data: undefined, isLoading: false, isPending: false }),
  useBrandingSettings: () => ({}),
}));
vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: { getState: () => ({ resetSettings: vi.fn() }) },
}));
vi.mock('@client/app/utils/clearClientCaches', () => ({ clearClientCaches: vi.fn().mockResolvedValue(undefined) }));

const appTheme = extendTheme({ ...getThemeConfig() });

/** The app's route shape for this flow: a root that wraps non-layout pages in a <main>, a public
 *  /login, and a guarded layout route whose beforeLoad awaits the session bootstrap. */
const buildRouter = () => {
  const rootRoute = createRootRoute({
    component: function Root() {
      const inLayout = useRouterState({ select: s => s.matches.some(m => m.routeId === '/_layout') });
      return inLayout ? (
        <Outlet />
      ) : (
        <Box component="main" sx={{ display: 'contents' }}>
          <Outlet />
        </Box>
      );
    },
  });
  const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: '/login', component: LoginPage });
  const layoutRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: '_layout',
    beforeLoad: async () => {
      await bootstrapSession();
      if (!useUser.getState().currentUser) throw redirect({ to: '/login' });
    },
    component: () => <Outlet />,
  });
  const page = (path: string) =>
    createRoute({ getParentRoute: () => layoutRoute, path, component: () => <div data-testid={`page-${path}`} /> });
  return createRouter({
    routeTree: rootRoute.addChildren([loginRoute, layoutRoute.addChildren([page('/projects'), page('/new')])]),
    history: createBrowserHistory(),
  });
};

/** Mirrors TanStackRouterProvider: the router sits in a different wrapper once there is a user, so
 *  signing in remounts the whole route tree while the router still matches /login. */
const AppRouter = ({ router }: { router: ReturnType<typeof buildRouter> }) => {
  const currentUser = useUser(s => s.currentUser);
  const routerComponent = <RouterProvider router={router} />;
  return currentUser ? <>{routerComponent}</> : <div data-testid="signed-out-wrapper">{routerComponent}</div>;
};

const mount = async (url: string) => {
  window.history.replaceState(null, '', url);
  const router = buildRouter();
  const seen: string[] = [];
  router.history.subscribe(({ location }) => seen.push(location.pathname));
  await act(() => router.load());
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={appTheme}>
        <AppRouter router={router} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return { router, seen };
};

/** Email step, then the code step, then verify: the real form's direct sign-in. */
const signInWithCode = async () => {
  const user = userEvent.setup();
  await user.click(within(await screen.findByTestId('login-email-input')).getByRole('textbox'));
  await user.paste('rider@test.com');
  await user.click(screen.getByTestId('login-continue-btn'));
  await user.click(within(await screen.findByTestId('login-otc-input')).getByRole('textbox'));
  await user.paste('12345678');
  await user.click(screen.getByTestId('login-verify-btn'));
};

const expectLandedOn = async (path: string, seen: string[]) => {
  await waitFor(() => expect(document.querySelector('[data-testid^="page-"]')).toBeTruthy());
  await act(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(`final=${window.location.pathname} seen=${JSON.stringify(seen)}`).toBe(
    `final=${path} seen=${JSON.stringify(seen.filter(p => p !== '/new'))}`
  );
  expect(screen.getByTestId(`page-${path}`)).toBeTruthy();
};

describe('LoginPage in the router - a fresh sign-in', () => {
  beforeEach(() => {
    resetSessionBootstrap();
    resetRefreshCoordinator();
    useAccessToken.setState({ accessToken: null, hasSession: false, mfaPending: false, expired: false });
    useUser.setState({ currentUser: null });
    mocks.verifyOTC.mockReset();
    mocks.mfa.options = null;
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ requiresRedirect: false }),
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  it('lands on redirectTo and stays there', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({ id: 'u1', username: 'rider', accessToken: 'fresh-access' });
    const { seen } = await mount('/login?redirectTo=%2Fprojects');
    await signInWithCode();
    vi.mocked(clearClientCaches).mockClear();
    await expectLandedOn('/projects', seen);
    expect(clearClientCaches).not.toHaveBeenCalled();
  });

  it('lands on the first landing after an email-code sign-in with no redirectTo', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({
      id: 'u1',
      username: 'rider',
      accessToken: 'fresh-access',
      firstLandingPath: '/projects',
    });
    const { seen } = await mount('/login');
    await signInWithCode();
    await expectLandedOn('/projects', seen);
  });

  it('lands on the first landing when the MFA challenge completes after an await', async () => {
    const { seen } = await mount('/login');
    await screen.findByTestId('login-email-input');
    await act(async () => {
      await Promise.resolve();
      useAccessToken.getState().setVerifiedSession('fresh-access');
      mocks.mfa.options?.onComplete({ user: { id: 'u1', username: 'rider', firstLandingPath: '/projects' } });
    });
    await expectLandedOn('/projects', seen);
  });

  it('keeps the form for a sign-in error even with a live cookie, after the error is stripped from the address', async () => {
    useAccessToken.setState({ hasSession: true });
    const calls: string[] = [];
    const realAdapter = api.defaults.adapter;
    api.defaults.adapter = ((config: InternalAxiosRequestConfig) => {
      calls.push(config.url ?? '');
      if (config.url === '/api/auth/refreshToken') {
        return Promise.resolve({
          data: { accessToken: 'fresh-access', user: { id: 'u1', username: 'rider' } },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        } as AxiosResponse);
      }
      return Promise.reject(new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config));
    }) as AxiosAdapter;
    window.history.replaceState(null, '', '/login?error=session_expired&redirectTo=%2Fprojects');
    const router = buildRouter();
    const seen: string[] = [];
    router.history.subscribe(({ location }) => seen.push(location.pathname));
    await act(() => router.load());

    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <CssVarsProvider theme={appTheme}>
            <AppRouter router={router} />
          </CssVarsProvider>
        </QueryClientProvider>
      );

      await screen.findByTestId('login-email-input');
      await waitFor(() => expect(clearClientCaches).toHaveBeenCalled());
      await act(() => new Promise(resolve => setTimeout(resolve, 50)));
      expect(window.location.search).toBe('?redirectTo=%2Fprojects');
      expect(calls).toEqual([]);
      expect(seen.filter(path => path !== '/login')).toEqual([]);
      expect(window.location.pathname).toBe('/login');
      expect(screen.getByTestId('login-email-input')).toBeTruthy();
    } finally {
      api.defaults.adapter = realAdapter;
    }
  });
});
