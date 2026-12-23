import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { AxiosError, AxiosHeaders } from 'axios';
import type { ExplorePublicItem, ExplorePublicResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  navMounts: vi.fn(),
  navUnmounts: vi.fn(),
}));

vi.mock('./utils/consentGuard', () => ({ enforceConsentRedirect: async () => undefined }));
vi.mock('./utils/sessionBootstrap', async importOriginal => ({
  ...(await importOriginal<typeof import('./utils/sessionBootstrap')>()),
  bootstrapSession: async () => undefined,
}));
vi.mock('./utils/pageBeacon', () => ({ startPageBeacon: vi.fn(), beaconPage: vi.fn() }));
vi.mock('./hooks/useQuestPageVisits', () => ({ QuestPageVisits: () => null }));
// Stand-ins for the signed-in app, so a test can see whether it is drawn and whether it remounts.
vi.mock('./contexts/ProviderBundle', () => ({
  ProviderBundle: ({ children }: { children: React.ReactNode }) => <div data-testid="signed-in-app">{children}</div>,
}));
vi.mock('@client/app/components/layouts/Notebook', () => ({
  default: function SideNavStub({ children }: { children: React.ReactNode }) {
    useEffect(() => {
      h.navMounts();
      return () => h.navUnmounts();
    }, []);
    return <main>{children}</main>;
  },
}));
vi.mock('./components/subscription/BillingDeepLinkModals', () => ({ default: () => null }));
vi.mock('./hooks/useExploreEnabled', () => ({
  useExploreEnabled: () => ({ ready: true, enabled: true, available: true, publicOpen: true }),
}));
vi.mock('./routes/login', () => ({ default: () => <div data-testid="login-page" /> }));
vi.mock('./routes/artifacts/index', () => ({ default: () => <div data-testid="artifacts-page" /> }));

import { router as appRouter } from './router';

const appTheme = extendTheme({ ...getThemeConfig() });

const publicItem = (publicId: string): ExplorePublicItem => ({
  publicId,
  url: `/p/u/owner/${publicId}`,
  title: `Page ${publicId}`,
  tags: ['charts'],
  kind: 'page',
  publishedAt: new Date().toISOString(),
  viewCount: 10,
  periodViews: 10,
  dailyViews: [],
  reactionCounts: { hot: 3, useful: 0, beautiful: 0, mindblown: 0 },
  publisher: { type: 'user', displayName: 'Ada Lovelace', avatarUrl: null },
});

const PUBLIC_PAGE: ExplorePublicResponse = {
  items: [publicItem('a'), publicItem('b')],
  nextSkip: null,
  rail: {
    creators: [
      { publisher: { type: 'user', displayName: 'Ada Lovelace', avatarUrl: null }, pageCount: 1, periodViews: 5 },
      { publisher: { type: 'user', displayName: 'Grace Hopper', avatarUrl: null }, pageCount: 1, periodViews: 4 },
    ],
    tags: [{ tag: 'charts', growthPercent: null }],
  },
};

function httpError(status: number, data: unknown) {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('Request failed', undefined, config, {}, { status, data, statusText: '', headers: {}, config });
}

type Server = { page?: ExplorePublicResponse; pageError?: unknown; openRegistration?: boolean };

function serve({ page = PUBLIC_PAGE, pageError, openRegistration = true }: Server = {}) {
  h.get.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/explore/public')) {
      if (pageError) throw pageError;
      return { data: page };
    }
    if (url.startsWith('/api/explore?')) return { data: { items: [], nextSkip: null } };
    if (url.includes('/api/v1/client-config/public')) return { data: { allow_open_registration: openRegistration } };
    return { data: {} };
  });
}

const requestedPaths = () => [
  ...new Set([h.get, h.post, h.put, h.del].flatMap(mock => mock.mock.calls.map(([url]) => String(url).split('?')[0]))),
];

function open(path: string) {
  const router = createRouter({
    routeTree: appRouter.routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <RouterProvider router={router as unknown as typeof appRouter} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return router;
}

const redirectOf = (link: HTMLElement) => {
  expect(link.tagName).toBe('A');
  const url = new URL(link.getAttribute('href') ?? '', 'https://app.example.test');
  return [url.pathname, url.searchParams.get('redirectTo')];
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(api, 'get').mockImplementation(h.get);
  vi.spyOn(api, 'post').mockImplementation(h.post);
  vi.spyOn(api, 'put').mockImplementation(h.put);
  vi.spyOn(api, 'delete').mockImplementation(h.del);
  useUser.setState({ currentUser: null });
  serve();
});
afterEach(() => {
  cleanup();
  useUser.setState({ currentUser: null });
});

describe('/explore signed out', () => {
  it('draws the public page in its own header, without the signed-in app', async () => {
    open('/explore');
    expect(await screen.findByTestId('explore-public-header')).toBeInTheDocument();
    expect(await screen.findByTestId('explore-spotlight')).toBeInTheDocument();
    expect(screen.queryByTestId('signed-in-app')).toBeNull();
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.queryByTestId('explore-audience-callout')).toBeNull();
  });

  it('requests only what a visitor with no session may read, reactions included', async () => {
    open('/explore?tab=new');
    fireEvent.click((await screen.findAllByTestId('explore-card'))[0]);
    fireEvent.click(await screen.findByTestId('reaction-bar-hot-btn'));
    await screen.findByTestId('explore-react-signin-dialog');
    await screen.findByTestId('explore-public-signup-btn');
    expect(requestedPaths().sort()).toEqual([
      '/api/explore/public',
      '/api/settings/logo',
      '/api/v1/client-config/public',
    ]);
  });

  it('sends sign in and sign up back to the same tab, filters and search', async () => {
    open('/explore?tab=views&period=week&tag=charts&q=orbit');
    const signUp = await screen.findByTestId('explore-public-signup-btn');
    const [loginPath, back] = redirectOf(screen.getByTestId('explore-public-signin-btn'));
    expect(loginPath).toBe('/login');
    expect(redirectOf(signUp)).toEqual(['/register', back]);
    const target = new URL(back ?? '', 'https://app.example.test');
    expect(target.pathname).toBe('/explore');
    expect(Object.fromEntries(target.searchParams)).toEqual({
      tab: 'views',
      period: 'week',
      tag: 'charts',
      q: 'orbit',
    });
  });

  it('offers only Sign in where registration is closed', async () => {
    serve({ openRegistration: false });
    open('/explore');
    await screen.findByTestId('explore-spotlight');
    await waitFor(() => expect(requestedPaths()).toContain('/api/v1/client-config/public'));
    expect(screen.getByTestId('explore-public-signin-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('explore-public-signup-btn')).toBeNull();
    expect(screen.queryByTestId('explore-public-join')).toBeNull();
  });

  it('goes to sign in, and back to Explore, when Explore is not open to visitors', async () => {
    serve({ pageError: httpError(403, { error: 'Explore is not available', code: 'FEATURE_DISABLED' }) });
    const router = open('/explore?tab=new');
    expect(await screen.findByTestId('login-page')).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ redirectTo: '/explore?tab=new' });
  });

  it('shows the error state, not sign in, when the list fails to load', async () => {
    serve({ pageError: httpError(500, { error: 'boom' }) });
    open('/explore');
    expect(await screen.findByTestId('explore-error', {}, { timeout: 8000 })).toBeInTheDocument();
    expect(screen.queryByTestId('login-page')).toBeNull();
  }, 10_000);

  it('still sends every other page to sign in', async () => {
    const router = open('/artifacts');
    expect(await screen.findByTestId('login-page')).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ redirectTo: '/artifacts' });
  });

  it('invites a visitor below a populated list, and in the empty state', async () => {
    open('/explore');
    const strip = await screen.findByTestId('explore-public-join');
    expect(within(strip).getByText('Make your own')).toBeInTheDocument();
    cleanup();

    serve({ page: { items: [], nextSkip: null } });
    open('/explore');
    const empty = await screen.findByTestId('explore-empty');
    expect(
      within(empty).getByText('Pages people share here will show up soon. Sign up to add one of yours.')
    ).toBeInTheDocument();
    expect(await within(empty).findByTestId('explore-empty-signup-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('explore-public-join')).toBeNull();
  });
});

describe('reacting signed out', () => {
  const quickLook = () => screen.queryByTestId('explore-quicklook');

  async function press() {
    open('/explore?tab=new');
    fireEvent.click((await screen.findAllByTestId('explore-card'))[0]);
    const reaction = await screen.findByTestId('reaction-bar-hot-btn');
    act(() => reaction.focus());
    fireEvent.click(reaction);
    return { reaction, dialog: await screen.findByTestId('explore-react-signin-dialog') };
  }

  it('asks to sign in, takes focus and leaves the count alone', async () => {
    const { reaction, dialog } = await press();
    expect(within(dialog).getByText('Sign in to react')).toBeInTheDocument();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(reaction).toHaveTextContent('3');
    expect(reaction).toHaveAttribute('aria-pressed', 'false');
    expect(redirectOf(within(dialog).getByTestId('explore-react-signin-btn'))).toEqual(['/login', '/explore?tab=new']);
  });

  it('Esc closes only the dialog and returns focus to the reaction', async () => {
    const { reaction, dialog } = await press();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('explore-react-signin-dialog')).toBeNull());
    expect(quickLook()).toBeInTheDocument();
    expect(document.activeElement).toBe(reaction);
  });

  it('arrow keys in the dialog do not change the page behind it', async () => {
    const { dialog } = await press();
    const before = quickLook()?.getAttribute('aria-label');
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(quickLook()?.getAttribute('aria-label')).toBe(before);
  });

  it('offers no profile, and keeps copy link and report', async () => {
    open('/explore?tab=new');
    fireEvent.click((await screen.findAllByTestId('explore-card'))[0]);
    fireEvent.click(await screen.findByTestId('explore-quicklook-more-btn'));
    expect(await screen.findByTestId('explore-quicklook-copy-link-btn')).toBeInTheDocument();
    expect(screen.getByTestId('explore-quicklook-report-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('explore-quicklook-profile-btn')).toBeNull();
  });
});

describe('/explore signed in', () => {
  it('keeps the signed-in app mounted moving to and from Explore', async () => {
    useUser.setState({ currentUser: { id: 'u1' } as never });
    const router = open('/artifacts');
    await screen.findByTestId('artifacts-page');
    await act(() => router.navigate({ to: '/explore' }));
    expect(await screen.findByTestId('explore-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('explore-public-header')).toBeNull();
    await act(() => router.navigate({ to: '/artifacts' }));
    await screen.findByTestId('artifacts-page');
    expect(h.navMounts).toHaveBeenCalledTimes(1);
    expect(h.navUnmounts).not.toHaveBeenCalled();
    expect(requestedPaths()).toContain('/api/explore');
    expect(requestedPaths()).not.toContain('/api/explore/public');
  });

  it('sends a session that ends on Explore to sign in, not to the public page', async () => {
    useUser.setState({ currentUser: { id: 'u1' } as never });
    open('/explore');
    await screen.findByTestId('explore-empty');
    act(() => useUser.setState({ currentUser: null }));
    expect(await screen.findByTestId('login-page')).toBeInTheDocument();
    expect(requestedPaths()).not.toContain('/api/explore/public');
  });
});
