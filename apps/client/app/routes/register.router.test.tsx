import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
import { getThemeConfig } from '@client/app/utils/themes';
import { useUser } from '@client/app/contexts/UserContext';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { resetRefreshCoordinator } from '@client/app/utils/refreshCoordinator';
import { bootstrapSession, resetSessionBootstrap } from '@client/app/utils/sessionBootstrap';
import RegisterPage from './register';

const mocks = vi.hoisted(() => ({
  verifyOTC: vi.fn(),
  sendOTC: vi.fn(),
  mfa: { options: null as { onComplete: (result: { user: Record<string, unknown> }) => void } | null },
}));

// The real Register renders here. Only its network and data hooks are replaced.
vi.mock('@client/app/hooks/data/auth', () => ({
  useSignupBotFields: () => ({ botFields: { formToken: 'tok', formExtra: '' }, honeypotProps: {} }),
  useSendOTC: () => ({ mutateAsync: mocks.sendOTC, isPending: false }),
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
vi.mock('@client/app/hooks/data/mfa', () => ({
  useVerifyMFA: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetupMFA: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useVerifyMFASetup: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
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
  usePublicConfig: () => ({ data: { allowOpenRegistration: true }, isLoading: false }),
  useBrandingSettings: () => ({}),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

/** The app's route shape for this flow: a root that wraps non-layout pages in a <main>, a public
 *  /register, and a guarded layout route whose beforeLoad awaits the session bootstrap. */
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
  const registerRoute = createRoute({ getParentRoute: () => rootRoute, path: '/register', component: RegisterPage });
  const layoutRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: '_layout',
    beforeLoad: async () => {
      await bootstrapSession();
      if (!useUser.getState().currentUser) throw redirect({ to: '/register' });
    },
    component: () => <Outlet />,
  });
  const page = (path: string) =>
    createRoute({ getParentRoute: () => layoutRoute, path, component: () => <div data-testid={`page-${path}`} /> });
  return createRouter({
    routeTree: rootRoute.addChildren([registerRoute, layoutRoute.addChildren([page('/projects'), page('/')])]),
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

const signUpWithCode = async () => {
  const user = userEvent.setup();
  const fill = async (testId: string, text: string) => {
    await user.click(within(await screen.findByTestId(testId)).getByRole('textbox'));
    await user.paste(text);
  };
  await fill('register-username-input', 'rider');
  await fill('register-email-input', 'rider@test.com');
  await user.click(within(screen.getByTestId('register-aup-tos-checkbox')).getByRole('checkbox'));
  await user.click(within(screen.getByTestId('register-age-checkbox')).getByRole('checkbox'));
  await user.click(screen.getByTestId('register-submit-btn'));
  await fill('register-otc-input', '12345678');
  await user.click(screen.getByTestId('register-verify-btn'));
};

const expectLandedOn = async (path: string, seen: string[]) => {
  await waitFor(() => expect(document.querySelector('[data-testid^="page-"]')).toBeTruthy());
  await act(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(`final=${window.location.pathname} seen=${JSON.stringify(seen)}`).toBe(
    `final=${path} seen=${JSON.stringify(seen.filter(p => p !== '/'))}`
  );
  expect(screen.getByTestId(`page-${path}`)).toBeTruthy();
};

describe('Register in the router - a fresh sign-up', () => {
  beforeEach(() => {
    resetSessionBootstrap();
    resetRefreshCoordinator();
    useAccessToken.setState({ accessToken: null, hasSession: false, mfaPending: false, expired: false });
    useUser.setState({ currentUser: null });
    mocks.verifyOTC.mockReset();
    mocks.sendOTC.mockResolvedValue({ pendingToken: 'ptok' });
    mocks.mfa.options = null;
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  it('lands on redirectTo and stays there', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({ user: { id: 'u1', username: 'rider' }, accessToken: 'fresh-access' });
    const { seen } = await mount('/register?redirectTo=%2Fprojects');
    await signUpWithCode();
    await expectLandedOn('/projects', seen);
  });

  it('lands on the first landing after a sign-up with no redirectTo', async () => {
    mocks.verifyOTC.mockResolvedValueOnce({
      user: { id: 'u1', username: 'rider', firstLandingPath: '/projects' },
      accessToken: 'fresh-access',
    });
    const { seen } = await mount('/register');
    await signUpWithCode();
    await expectLandedOn('/projects', seen);
  });

  it('lands on the first landing when the MFA challenge completes after an await', async () => {
    const { seen } = await mount('/register');
    await screen.findByTestId('register-username-input');
    await act(async () => {
      await Promise.resolve();
      useAccessToken.getState().setVerifiedSession('fresh-access');
      mocks.mfa.options?.onComplete({ user: { id: 'u1', username: 'rider', firstLandingPath: '/projects' } });
    });
    await expectLandedOn('/projects', seen);
  });
});
