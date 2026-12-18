import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import { getThemeConfig } from '@client/app/utils/themes';
import ProfilePage from './$id';

const PROFILE_ID = 'qa-explore-nonexistent';
const USER_URL = `/api/users/${PROFILE_ID}`;
// A round trip on staging takes about this long; the loop the page had ran at about 2 requests a second.
const RESPONSE_DELAY_MS = 250;

const mockGet = vi.fn();

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: (...args: unknown[]) => mockGet(...args) },
}));
vi.mock('@tanstack/react-router', () => ({ useParams: () => ({ id: PROFILE_ID }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'viewer-1' } }) }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: vi.fn() }) }));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: () => undefined }));
vi.mock('@client/app/hooks/data/friends', () => ({
  useGetFriendshipByUserId: () => ({ isPending: false, data: null }),
  useSendFriendRequest: () => ({ mutate: vi.fn(), isPending: false }),
  useUnfriend: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/projects', () => ({
  useGetJoinedProjects: () => ({ isPending: false, data: [] }),
}));
vi.mock('@client/app/components/Project/Card', () => ({ default: () => null }));
vi.mock('@client/app/components/ProfileModal/ProfileDataForm', () => ({ default: () => null }));
vi.mock('@client/app/components/ProfileModal/UploadProfilePhotoModal', () => ({ default: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });

const httpError = (status: number) =>
  new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data: { error: 'Resource not found' },
    headers: {},
    config: { headers: new AxiosHeaders() },
  } as AxiosResponse);

const respondAfterDelay = (outcome: () => Promise<unknown>) =>
  new Promise((resolve, reject) => {
    setTimeout(() => outcome().then(resolve, reject), RESPONSE_DELAY_MS);
  });

const renderPage = () => {
  // Same query defaults as the app's client in providers.tsx.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <CssVarsProvider theme={appTheme}>
      <QueryClientProvider client={queryClient}>
        <ProfilePage />
      </QueryClientProvider>
    </CssVarsProvider>
  );
  return queryClient;
};

const userLookups = () => mockGet.mock.calls.filter(([url]) => url === USER_URL).length;

const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

describe('ProfilePage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockGet.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a not-found state for an unknown id and asks for the user once over 10 s', async () => {
    mockGet.mockImplementation(() => respondAfterDelay(() => Promise.reject(httpError(404))));

    renderPage();
    await advance(10_000);

    expect(userLookups()).toBe(1);
    expect(screen.getByTestId('profile-not-found').textContent).toBe("We couldn't find that profile.");
    expect(screen.queryByTestId('profile-load-error')).toBeNull();
    expect(screen.queryByTestId('profile-retry-btn')).toBeNull();
  });

  it('shows a load error with a retry for a failed lookup that is not a 404, without looping', async () => {
    mockGet.mockImplementation(() => respondAfterDelay(() => Promise.reject(httpError(500))));

    renderPage();
    await advance(10_000);

    expect(userLookups()).toBe(1);
    expect(screen.getByTestId('profile-load-error').textContent).toBe("We couldn't load that profile.");
    expect(screen.queryByTestId('profile-not-found')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByTestId('profile-retry-btn'));
    });
    await advance(10_000);

    expect(userLookups()).toBe(2);
    expect(screen.getByTestId('profile-load-error')).toBeTruthy();
  });

  it('still renders an existing user', async () => {
    mockGet.mockImplementation(() =>
      respondAfterDelay(() => Promise.resolve({ data: { id: PROFILE_ID, name: 'Ada Example', email: 'ada@example.com' } }))
    );

    renderPage();
    await advance(10_000);

    expect(screen.getAllByText('Ada Example').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('profile-not-found')).toBeNull();
    expect(screen.queryByTestId('profile-load-error')).toBeNull();
    expect(userLookups()).toBe(1);
  });

  it('keeps a loaded profile on screen when a later refetch fails', async () => {
    const existingUser = { id: PROFILE_ID, name: 'Ada Example', email: 'ada@example.com' };
    mockGet.mockImplementationOnce(() => respondAfterDelay(() => Promise.resolve({ data: existingUser })));
    mockGet.mockImplementation(() => respondAfterDelay(() => Promise.reject(httpError(500))));

    const queryClient = renderPage();
    await advance(1_000);
    await act(async () => {
      void queryClient.invalidateQueries({ queryKey: ['users', PROFILE_ID] });
    });
    await advance(1_000);

    expect(userLookups()).toBe(2);
    expect(screen.getAllByText('Ada Example').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('profile-load-error')).toBeNull();
  });
});
