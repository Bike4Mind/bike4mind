import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, InfiniteData } from '@tanstack/react-query';
import React from 'react';
import {
  useGetSessionQuests,
  useGetOwnSessions,
  getOrFetchSession,
  useSummarizeSession,
  useUpdateSession,
  useUpdateSessionTags,
  sessionMatchesListFilters,
  updateSessionsQueryData,
  useCloneSession,
  useForkSession,
  useSnipSession,
  useOwnSessionCount,
  useSubscribeToSession,
  useSubscribeToSessionQuests,
  useSessionHasOnlyLowSignalPrompts,
  placeLiveQuest,
} from './sessions';
import { useSubscribeCollection } from '@client/app/utils/react-query';
import { api } from '@client/app/contexts/ApiContext';
import { setSessionLayout } from '@client/app/hooks/useSessionLayout';
import { IChatHistoryItemDocument, ISessionDocument } from '@bike4mind/common';
// Mocked below (vi.mock is hoisted); imported so the toast assertions can read the spy.
import { toast } from 'sonner';

// Avoid pulling axios + auth wiring into the test - spy on the API calls so we
// can assert "did NOT fetch" cleanly.
vi.mock('@client/app/utils/sessionsAPICalls', async () => {
  const actual = await vi.importActual<object>('@client/app/utils/sessionsAPICalls');
  return {
    ...actual,
    cloneSession: vi.fn(),
    getChatMessages: vi.fn(),
    getSessionsFromServer: vi.fn(),
    getSessionByIdFromServer: vi.fn(),
    generateSessionSummary: vi.fn(),
    generateSessionTags: vi.fn(),
    updateSessionToServer: vi.fn(),
  };
});

// useGetOwnSessions gates on currentUser; provide a stable signed-in user.
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'u1' } }),
}));

vi.mock('@client/app/utils/react-query', async () => ({
  ...(await vi.importActual<object>('@client/app/utils/react-query')),
  useSubscribeCollection: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

// Hoisted rather than created inside the factory: a factory that returns fresh `vi.fn()`s on every
// call leaves `endJob` unassertable, and deleting it from both error paths keeps the suite green -
// a surviving mutant on the user-visible half of a refusal, which is the spinner never stopping.
const { startJob, endJob } = vi.hoisted(() => ({ startJob: vi.fn(), endJob: vi.fn() }));

vi.mock('@client/app/hooks/useJobStatus', () => ({
  useJobStatus: () => ({ startJob, endJob, isJobRunning: vi.fn(() => false) }),
}));

import {
  cloneSession,
  getChatMessages,
  getSessionsFromServer,
  getSessionByIdFromServer,
  generateSessionSummary,
  generateSessionTags,
  updateSessionToServer,
} from '@client/app/utils/sessionsAPICalls';

/**
 * A rejection shaped the way axios actually rejects: `.message` is the generic status line and the
 * server's own reason lives at `response.data.error`. A bare `Error` whose `.message` is already the
 * server text would make the extraction assertion vacuous. See dataLakes.test.ts for the original.
 * `errorCode` is optional because `getInsufficientCreditsMessage` gates strictly on
 * `'insufficient_credits'` - only that value is meant to be extracted.
 */
const axiosRefusal = (status: number, serverMessage: string, errorCode?: string) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data: { error: serverMessage, errorCode } },
  });

const renderWithClient = (sessionId: string | null) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const utils = renderHook(() => useGetSessionQuests(sessionId), { wrapper });
  return { ...utils, queryClient };
};

describe('useGetSessionQuests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSessionLayout({ pendingOptimisticId: null });
  });

  // Regression test. The hook used to remap its queryKey to
  // `['quests', 'session', null]` whenever the id was an optimistic placeholder,
  // which silently detached it from `createOptimisticQuest`'s write site under
  // `['quests', 'session', <tmpId>]`. That's how a send-error reply ended up in
  // cache but never rendered in the chat.
  it('reads optimistic data written under the same tmpId and does not fetch', async () => {
    const tmpId = 'optimistic-session-abc-123';
    const optimisticPage = {
      data: [
        {
          id: 'optimistic-quest-' + tmpId,
          sessionId: tmpId,
          prompt: 'hello world',
          replies: ['**Error:** Request blocked by CDN (CloudFront, status 403)…'],
          status: 'done',
        },
      ],
      hasMore: false,
    };

    const { result, queryClient } = renderWithClient(tmpId);
    queryClient.setQueryData(['quests', 'session', tmpId], {
      pages: [optimisticPage],
      pageParams: [{ page: 1 }],
    });

    await waitFor(() => {
      expect(result.current.data?.pages[0]?.data[0]?.prompt).toBe('hello world');
    });
    expect(result.current.data?.pages[0]?.data[0]?.replies?.[0]).toMatch(/Error:/);
    expect(getChatMessages).not.toHaveBeenCalled();
  });

  it('does not fetch when sessionId matches the pending optimistic id', async () => {
    const tmpId = 'optimistic-session-xyz-789';
    setSessionLayout({ pendingOptimisticId: tmpId });

    renderWithClient(tmpId);

    // No waitFor - query is disabled, so there's nothing to wait on; an
    // immediate assertion is enough.
    expect(getChatMessages).not.toHaveBeenCalled();
  });

  it('fetches for a real (non-optimistic) sessionId', async () => {
    const realId = '507f1f77bcf86cd799439011';
    vi.mocked(getChatMessages).mockResolvedValue({ data: [], hasMore: false });

    renderWithClient(realId);

    await waitFor(() => {
      expect(getChatMessages).toHaveBeenCalledWith(
        realId,
        expect.objectContaining({ pagination: { page: 1, limit: 10 }, sort: 'desc' })
      );
    });
  });

  it('does not fetch when sessionId is null', () => {
    renderWithClient(null);
    expect(getChatMessages).not.toHaveBeenCalled();
  });
});

describe('useSessionHasOnlyLowSignalPrompts', () => {
  const SESSION = '507f1f77bcf86cd799439011';
  const seedQuests = (queryClient: QueryClient, prompts: string[]) =>
    queryClient.setQueryData(['quests', 'session', SESSION], {
      pages: [{ data: prompts.map(prompt => ({ sessionId: SESSION, prompt })), hasMore: false }],
      pageParams: [{ page: 1 }],
    });
  const render = (enabled: boolean) => {
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const utils = renderHook(() => useSessionHasOnlyLowSignalPrompts(SESSION, enabled), { wrapper });
    return { ...utils, queryClient };
  };

  beforeEach(() => vi.clearAllMocks());

  it('is false while no quests are cached, and never fetches them', () => {
    const { result } = render(true);
    expect(result.current).toBe(false);
    expect(getChatMessages).not.toHaveBeenCalled();
  });

  it('follows the cache as a greeting lands and then a prompt with substance', async () => {
    const { result, queryClient } = render(true);

    act(() => seedQuests(queryClient, ['Hello']));
    await waitFor(() => expect(result.current).toBe(true));

    act(() => seedQuests(queryClient, ['Explain how DNS caching works', 'Hello']));
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('is false when disabled, whatever the cache holds', () => {
    const { result, queryClient } = render(false);
    act(() => seedQuests(queryClient, ['Hello']));
    expect(result.current).toBe(false);
  });
});

// The cold-load double-fetch was caused by a removeQueries() effect that
// evicted the in-flight query on mount. The fix moves the "trim to page 1 on
// remount" concern into useGetOwnSessions' refetchOnMount (returning false so it
// never triggers a refetch). These guard that behavior.
type SessionsPage = { data: ISessionDocument[]; hasMore: boolean };
const OWN_KEY = ['sessions', 'own', '', ''];

const makePage = (id: string, hasMore: boolean): SessionsPage => ({ data: [{ id } as ISessionDocument], hasMore });

const renderOwnWith = (seed?: InfiniteData<SessionsPage>) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (seed) queryClient.setQueryData(OWN_KEY, seed);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const utils = renderHook(() => useGetOwnSessions(''), { wrapper });
  return { ...utils, queryClient };
};

describe('useGetOwnSessions refetchOnMount trim', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSessionsFromServer).mockResolvedValue({ data: [], hasMore: false });
  });

  it('trims cached pages to page 1 on mount and does NOT refetch', async () => {
    const { queryClient } = renderOwnWith({
      pages: [makePage('s1', true), makePage('s2', false)],
      pageParams: [{ page: 1 }, { page: 2 }],
    });

    await waitFor(() => {
      const data = queryClient.getQueryData<InfiniteData<SessionsPage>>(OWN_KEY);
      expect(data?.pages).toHaveLength(1);
    });
    expect(queryClient.getQueryData<InfiniteData<SessionsPage>>(OWN_KEY)?.pageParams).toEqual([{ page: 1 }]);
    // The whole point: no second fetch is triggered on (re)mount.
    expect(getSessionsFromServer).not.toHaveBeenCalled();
  });

  it('still performs the initial cold fetch exactly once when there is no cached data', async () => {
    renderOwnWith();

    await waitFor(() => {
      expect(getSessionsFromServer).toHaveBeenCalledTimes(1);
    });
    // refetchOnMount only governs refetch of EXISTING data - the cold fetch runs once.
    expect(getSessionsFromServer).toHaveBeenCalledTimes(1);
  });
});

describe('useGetOwnSessions paging', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks for the next page by the keyset cursor the server minted', async () => {
    vi.mocked(getSessionsFromServer)
      .mockResolvedValueOnce({ data: [{ id: 's1' } as ISessionDocument], hasMore: true, nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ data: [{ id: 's2' } as ISessionDocument], hasMore: false, nextCursor: null });
    const { result } = renderOwnWith();
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));

    await result.current.fetchNextPage();

    await waitFor(() => expect(getSessionsFromServer).toHaveBeenCalledTimes(2));
    expect(vi.mocked(getSessionsFromServer).mock.calls[0][1]).toMatchObject({ pagination: { page: 1 } });
    expect(vi.mocked(getSessionsFromServer).mock.calls[0][1]?.cursor).toBeUndefined();
    expect(vi.mocked(getSessionsFromServer).mock.calls[1][1]).toMatchObject({
      pagination: { page: 2 },
      cursor: 'cursor-1',
    });
  });

  it('falls back to the page number when the server mints no cursor', async () => {
    vi.mocked(getSessionsFromServer)
      .mockResolvedValueOnce({ data: [{ id: 's1' } as ISessionDocument], hasMore: true })
      .mockResolvedValueOnce({ data: [], hasMore: false });
    const { result } = renderOwnWith();
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));

    await result.current.fetchNextPage();

    await waitFor(() => expect(getSessionsFromServer).toHaveBeenCalledTimes(2));
    expect(vi.mocked(getSessionsFromServer).mock.calls[1][1]).toMatchObject({ pagination: { page: 2 } });
    expect(vi.mocked(getSessionsFromServer).mock.calls[1][1]?.cursor).toBeUndefined();
  });
});

// Regression test. After sending the first message on /new, a race
// between context propagation and the navigation to /notebooks/<tmpId> could
// cause SessionContainer to invoke `changeSession` (-> getOrFetchSession) with
// the optimistic tmpId. That used to hit GET /api/sessions/optimistic-session-...
// and 404. The fix keeps optimistic IDs entirely client-side.
describe('getOrFetchSession optimistic-id guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns cached synthetic session without hitting the server', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tmpId = 'optimistic-session-abc-123';
    const synthetic = { id: tmpId, name: 'New Notebook' } as ISessionDocument;
    queryClient.setQueryData(['sessions', tmpId], synthetic);

    const result = await getOrFetchSession(queryClient, tmpId);

    expect(result).toBe(synthetic);
    expect(getSessionByIdFromServer).not.toHaveBeenCalled();
  });

  it('throws (does NOT fetch) when an optimistic id has no cache entry', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await expect(getOrFetchSession(queryClient, 'optimistic-session-missing')).rejects.toThrow(
      /No cached session for optimistic id/
    );
    expect(getSessionByIdFromServer).not.toHaveBeenCalled();
  });
});

const SESSION_ID = 'session-1';
const SESSION_NAME = 'Q3 planning';

const renderMutationWithSeededSession = <T,>(useHook: () => T) => {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  queryClient.setQueryData(['sessions', SESSION_ID], { id: SESSION_ID, name: SESSION_NAME } as ISessionDocument);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(useHook, { wrapper });
};

// Regression tests. The success toast used to fire from inside mutationFn - i.e. optimistically,
// on click, before the request was even accepted. A credit-refused request would then show
// "Started summarizing ..." and immediately contradict itself with the refusal. It now fires only
// from onSuccess, once the request is actually accepted.
describe('useSummarizeSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('toasts success only after the request is accepted', async () => {
    vi.mocked(generateSessionSummary).mockResolvedValueOnce({ status: 'started' });
    const { result } = renderMutationWithSeededSession(() => useSummarizeSession());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(toast.success).toHaveBeenCalledWith(`Started summarizing "${SESSION_NAME}"`);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('never toasts success on a rejected mutation', async () => {
    vi.mocked(generateSessionSummary).mockRejectedValueOnce(axiosRefusal(500, 'Internal error'));
    const { result } = renderMutationWithSeededSession(() => useSummarizeSession());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('surfaces the server credit message on a 422 insufficient-credits refusal', async () => {
    const serverMessage = 'You need 50 more credits to summarize this session';
    vi.mocked(generateSessionSummary).mockRejectedValueOnce(axiosRefusal(422, serverMessage, 'insufficient_credits'));
    const { result } = renderMutationWithSeededSession(() => useSummarizeSession());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toast.error).toHaveBeenCalledWith(serverMessage);
  });

  // The refusal's other half: the toast explains it, but the spinner started in `mutationFn` has
  // to stop too, or the notebook reads as "still summarizing" forever.
  it('clears the running job when the request is refused', async () => {
    vi.mocked(generateSessionSummary).mockRejectedValueOnce(
      axiosRefusal(422, 'Not enough credits', 'insufficient_credits')
    );
    const { result } = renderMutationWithSeededSession(() => useSummarizeSession());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(startJob).toHaveBeenCalledWith(SESSION_ID, 'summarize');
    expect(endJob).toHaveBeenCalledWith(SESSION_ID, 'summarize');
  });

  it('falls back to the generic failure message for an unrelated rejection', async () => {
    vi.mocked(generateSessionSummary).mockRejectedValueOnce(axiosRefusal(500, 'Internal error'));
    const { result } = renderMutationWithSeededSession(() => useSummarizeSession());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toast.error).toHaveBeenCalledWith(`Failed to start summarizing "${SESSION_NAME}"`);
  });
});

// Same regression coverage as useSummarizeSession, for the tags mutation.
describe('useUpdateSessionTags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('toasts success only after the request is accepted', async () => {
    vi.mocked(generateSessionTags).mockResolvedValueOnce({ status: 'started' });
    const { result } = renderMutationWithSeededSession(() => useUpdateSessionTags());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(toast.success).toHaveBeenCalledWith(`Started generating tags for "${SESSION_NAME}"`);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('never toasts success on a rejected mutation', async () => {
    vi.mocked(generateSessionTags).mockRejectedValueOnce(axiosRefusal(500, 'Internal error'));
    const { result } = renderMutationWithSeededSession(() => useUpdateSessionTags());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('surfaces the server credit message on a 422 insufficient-credits refusal', async () => {
    const serverMessage = 'You need 50 more credits to generate tags for this session';
    vi.mocked(generateSessionTags).mockRejectedValueOnce(axiosRefusal(422, serverMessage, 'insufficient_credits'));
    const { result } = renderMutationWithSeededSession(() => useUpdateSessionTags());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toast.error).toHaveBeenCalledWith(serverMessage);
  });

  // See useSummarizeSession: a refusal has to stop the spinner it started, not just toast.
  it('clears the running job when the request is refused', async () => {
    vi.mocked(generateSessionTags).mockRejectedValueOnce(
      axiosRefusal(422, 'Not enough credits', 'insufficient_credits')
    );
    const { result } = renderMutationWithSeededSession(() => useUpdateSessionTags());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(startJob).toHaveBeenCalledWith(SESSION_ID, 'generateTags');
    expect(endJob).toHaveBeenCalledWith(SESSION_ID, 'generateTags');
  });

  it('falls back to the generic failure message for an unrelated rejection', async () => {
    vi.mocked(generateSessionTags).mockRejectedValueOnce(axiosRefusal(500, 'Internal error'));
    const { result } = renderMutationWithSeededSession(() => useUpdateSessionTags());

    result.current.mutate(SESSION_ID);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toast.error).toHaveBeenCalledWith(`Failed to start generating tags for "${SESSION_NAME}"`);
  });
});

// Truth table for the predicate gating updateSessionsQueryData's create-path: must stay in
// lockstep with the server's sessionListFilterQuery (SessionModel.ts).
describe('sessionMatchesListFilters', () => {
  const webSession = { imageCount: 0, origin: undefined } as Pick<ISessionDocument, 'imageCount' | 'origin'>;
  const apiSession = {
    imageCount: 0,
    origin: { channel: 'api' },
  } as Pick<ISessionDocument, 'imageCount' | 'origin'>;

  it('matches everything when there are no filters', () => {
    expect(sessionMatchesListFilters(webSession, undefined)).toBe(true);
    expect(sessionMatchesListFilters(apiSession, undefined)).toBe(true);
  });

  it('treats a session with no recorded origin as "web" for both origin and excludeOrigin', () => {
    expect(sessionMatchesListFilters(webSession, { origin: 'web' })).toBe(true);
    expect(sessionMatchesListFilters(webSession, { origin: 'api' })).toBe(false);
    expect(sessionMatchesListFilters(webSession, { excludeOrigin: 'web' })).toBe(false);
    expect(sessionMatchesListFilters(webSession, { excludeOrigin: 'api' })).toBe(true);
  });

  it('matches an explicit origin.channel against origin / excludeOrigin', () => {
    expect(sessionMatchesListFilters(apiSession, { origin: 'api' })).toBe(true);
    expect(sessionMatchesListFilters(apiSession, { origin: 'web' })).toBe(false);
    expect(sessionMatchesListFilters(apiSession, { excludeOrigin: 'api' })).toBe(false);
    expect(sessionMatchesListFilters(apiSession, { excludeOrigin: 'web' })).toBe(true);
  });

  it('gates on hasImages in both directions, treating a missing imageCount as zero', () => {
    const noCount = { origin: undefined } as Pick<ISessionDocument, 'imageCount' | 'origin'>;
    expect(sessionMatchesListFilters(noCount, { hasImages: false })).toBe(true);
    expect(sessionMatchesListFilters(noCount, { hasImages: true })).toBe(false);
    expect(sessionMatchesListFilters({ ...webSession, imageCount: 2 }, { hasImages: true })).toBe(true);
    expect(sessionMatchesListFilters({ ...webSession, imageCount: 2 }, { hasImages: false })).toBe(false);
  });

  it('requires every set filter to match (AND, not OR)', () => {
    const apiWithImages = { imageCount: 3, origin: { channel: 'api' } } as Pick<
      ISessionDocument,
      'imageCount' | 'origin'
    >;
    expect(sessionMatchesListFilters(apiWithImages, { origin: 'api', hasImages: true })).toBe(true);
    expect(sessionMatchesListFilters(apiWithImages, { origin: 'api', hasImages: false })).toBe(false);
    expect(sessionMatchesListFilters(apiWithImages, { origin: 'web', hasImages: true })).toBe(false);
  });
});

// Integration-level: a real QueryClient holding several simultaneously-cached filtered variants
// of the sidebar list (the actual shape sidenavFilters.ts produces), proving a single write only
// lands in the caches whose filter it satisfies. This is the regression this fix exists for: an
// API-created session fanning in over the "Hide API" view must never appear there, even for one frame.
describe('updateSessionsQueryData', () => {
  const apiOriginSession = {
    id: 'new-api-session',
    name: 'From API key',
    imageCount: 0,
    origin: { channel: 'api' },
  } as ISessionDocument;

  const seedEmptyPage = (queryClient: QueryClient, key: unknown[]) =>
    queryClient.setQueryData<InfiniteData<SessionsPage>>(key as readonly unknown[], {
      pages: [{ data: [], hasMore: false }],
      pageParams: [{ page: 1 }],
    });

  const dataOf = (queryClient: QueryClient, key: unknown[]) =>
    queryClient.getQueryData<InfiniteData<SessionsPage>>(key as readonly unknown[])?.pages[0]?.data ?? [];

  it('creates into an unfiltered cache and into a cache whose origin filter the session satisfies', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const unfilteredKey = ['sessions', 'own', '', ''];
    const matchingOriginKey = ['sessions', 'own', '', '', { origin: 'api' }];
    seedEmptyPage(queryClient, unfilteredKey);
    seedEmptyPage(queryClient, matchingOriginKey);

    updateSessionsQueryData(queryClient, 'write', apiOriginSession);

    expect(dataOf(queryClient, unfilteredKey)).toContainEqual(expect.objectContaining({ id: 'new-api-session' }));
    expect(dataOf(queryClient, matchingOriginKey)).toContainEqual(expect.objectContaining({ id: 'new-api-session' }));
  });

  it('does NOT create into a cache whose filter the session fails to satisfy (the "Hide API" regression)', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const hideApiKey = ['sessions', 'own', '', '', { excludeOrigin: 'api' }];
    const imagesOnlyKey = ['sessions', 'own', '', '', { hasImages: true }];
    seedEmptyPage(queryClient, hideApiKey);
    seedEmptyPage(queryClient, imagesOnlyKey);

    updateSessionsQueryData(queryClient, 'write', apiOriginSession);

    expect(dataOf(queryClient, hideApiKey)).toHaveLength(0);
    expect(dataOf(queryClient, imagesOnlyKey)).toHaveLength(0);
  });

  it('never creates a temporary session into a list cache, while a standard one still lands', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ownKey = ['sessions', 'own', '', ''];
    seedEmptyPage(queryClient, ownKey);

    updateSessionsQueryData(queryClient, 'write', { ...apiOriginSession, id: 'temp', retentionMode: 'temporary' });
    updateSessionsQueryData(queryClient, 'write', { ...apiOriginSession, id: 'standard' });

    expect(dataOf(queryClient, ownKey).map(s => s.id)).toEqual(['standard']);
  });

  it('still updates an item already present in a filtered cache in place, independent of the filter gate', () => {
    // The create-path gate assumes origin/imageCount only ever move further INTO a match
    // (see sessionMatchesListFilters' doc comment); an update to an item already cached is
    // therefore never blocked, only a brand-new insert is.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const hideApiKey = ['sessions', 'own', '', '', { excludeOrigin: 'api' }];
    queryClient.setQueryData<InfiniteData<SessionsPage>>(hideApiKey as readonly unknown[], {
      pages: [{ data: [{ ...apiOriginSession, name: 'Old name' }], hasMore: false }],
      pageParams: [{ page: 1 }],
    });

    updateSessionsQueryData(queryClient, 'write', apiOriginSession);

    expect(dataOf(queryClient, hideApiKey)).toContainEqual(expect.objectContaining({ name: 'From API key' }));
  });

  it('creates only into the cached list whose surface slot matches the session surface', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mainKey = ['sessions', 'own', '', ''];
    const optiKey = ['sessions', 'own', '', 'opti'];
    seedEmptyPage(queryClient, mainKey);
    seedEmptyPage(queryClient, optiKey);

    updateSessionsQueryData(queryClient, 'write', { ...apiOriginSession, id: 'surfaced', surface: 'opti' });
    updateSessionsQueryData(queryClient, 'write', { ...apiOriginSession, id: 'main' });

    expect(dataOf(queryClient, mainKey).map(s => s.id)).toEqual(['main']);
    expect(dataOf(queryClient, optiKey).map(s => s.id)).toEqual(['surfaced']);
  });

  it('does NOT create into a searched own or shared list, but still creates into the unsearched ones', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ownSearchKey = ['sessions', 'own', 'zzqq-no-such-notebook', ''];
    const sharedSearchKey = ['sessions', 'shared', 'zzqq-no-such-notebook'];
    const ownKey = ['sessions', 'own', '', ''];
    const sharedKey = ['sessions', 'shared', ''];
    for (const key of [ownSearchKey, sharedSearchKey, ownKey, sharedKey]) seedEmptyPage(queryClient, key);

    updateSessionsQueryData(queryClient, 'write', { ...apiOriginSession, id: 'open-notebook' }, [
      ['sessions', 'own'],
      ['sessions', 'shared'],
    ]);

    expect(dataOf(queryClient, ownSearchKey)).toHaveLength(0);
    expect(dataOf(queryClient, sharedSearchKey)).toHaveLength(0);
    expect(dataOf(queryClient, ownKey).map(s => s.id)).toEqual(['open-notebook']);
    expect(dataOf(queryClient, sharedKey).map(s => s.id)).toEqual(['open-notebook']);
  });

  it('still updates a session in place inside a searched list whose results already hold it', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ownSearchKey = ['sessions', 'own', 'from', ''];
    queryClient.setQueryData<InfiniteData<SessionsPage>>(ownSearchKey, {
      pages: [{ data: [{ ...apiOriginSession, name: 'From old name' }], hasMore: false }],
      pageParams: [{ page: 1 }],
    });

    updateSessionsQueryData(queryClient, 'write', apiOriginSession);

    expect(dataOf(queryClient, ownSearchKey)).toEqual([expect.objectContaining({ name: 'From API key' })]);
  });
});

// Clone, fork and snip write their copy through updateSessionsQueryData, so a copy failing a cached list's Content/Origin filter must not be
// spliced into it - the same "Hide API" regression the gate exists for.
describe('copy-path cache writes', () => {
  // restoreAllMocks only restores vi.spyOn spies; module-level vi.fn()s (toast, cloneSession) keep their calls unless cleared.
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  const unfilteredKey = ['sessions', 'own', '', ''];
  const hideApiKey = ['sessions', 'own', '', '', { excludeOrigin: 'api' }];
  const apiCopy = { id: 'copy-1', name: 'Copy', origin: { channel: 'api' } } as ISessionDocument;

  const dataOf = (queryClient: QueryClient, key: unknown[]) =>
    queryClient.getQueryData<InfiniteData<SessionsPage>>(key as readonly unknown[])?.pages[0]?.data ?? [];

  const seedLists = (queryClient: QueryClient) => {
    for (const key of [unfilteredKey, hideApiKey]) {
      queryClient.setQueryData<InfiniteData<SessionsPage>>(key as readonly unknown[], {
        pages: [{ data: [], hasMore: false }],
        pageParams: [{ page: 1 }],
      });
    }
  };

  const wrapperFor = (queryClient: QueryClient) => {
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    return wrapper;
  };

  const expectGatedCopy = (queryClient: QueryClient) => {
    expect(dataOf(queryClient, unfilteredKey)).toContainEqual(expect.objectContaining({ id: 'copy-1' }));
    expect(dataOf(queryClient, hideApiKey)).toHaveLength(0);
  };

  it('clone writes the copy through the filter gate', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    seedLists(queryClient);
    vi.mocked(cloneSession).mockResolvedValueOnce(apiCopy);
    const { result } = renderHook(() => useCloneSession(), { wrapper: wrapperFor(queryClient) });
    result.current.mutate(SESSION_ID);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectGatedCopy(queryClient);
  });

  it('fork writes the copy through the filter gate', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    seedLists(queryClient);
    vi.spyOn(api, 'post').mockResolvedValueOnce({ data: apiCopy });
    const { result } = renderHook(() => useForkSession(), { wrapper: wrapperFor(queryClient) });
    result.current.mutate({ sessionId: SESSION_ID, messageId: 'm1' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectGatedCopy(queryClient);
  });

  it('snip writes the copy through the filter gate', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    seedLists(queryClient);
    vi.spyOn(api, 'post').mockResolvedValueOnce({ data: apiCopy });
    const { result } = renderHook(() => useSnipSession(), { wrapper: wrapperFor(queryClient) });
    result.current.mutate({ sessionId: SESSION_ID, messageId: 'm1' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectGatedCopy(queryClient);
  });

  it('a rejected snip toasts the failure and leaves every cached list untouched', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    seedLists(queryClient);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    vi.spyOn(api, 'post').mockRejectedValueOnce(axiosRefusal(500, 'Internal error'));
    const { result } = renderHook(() => useSnipSession(), { wrapper: wrapperFor(queryClient) });
    result.current.mutate({ sessionId: SESSION_ID, messageId: 'm1' });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(toast.error).toHaveBeenCalledWith('Failed to snip session');
    expect(toast.success).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    for (const key of [unfilteredKey, hideApiKey]) {
      expect(queryClient.getQueryData(key)).toEqual({
        pages: [{ data: [], hasMore: false }],
        pageParams: [{ page: 1 }],
      });
    }
  });

  // Clone, fork and snip share the gate, so one hook covers the surface guard for all three.
  it('a surfaced copy is not inserted into a cached main list, nor a main-list copy into a surface list', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const optiKey = ['sessions', 'own', '', 'opti'];
    for (const key of [unfilteredKey, optiKey]) {
      queryClient.setQueryData<InfiniteData<SessionsPage>>(key as readonly unknown[], {
        pages: [{ data: [], hasMore: false }],
        pageParams: [{ page: 1 }],
      });
    }
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    vi.spyOn(api, 'post')
      .mockResolvedValueOnce({ data: { id: 'opti-copy', name: 'Copy', surface: 'opti' } })
      .mockResolvedValueOnce({ data: { id: 'main-copy', name: 'Copy' } });
    const { result } = renderHook(() => useSnipSession(), { wrapper: wrapperFor(queryClient) });

    await result.current.mutateAsync({ sessionId: SESSION_ID, messageId: 'm1' });
    await result.current.mutateAsync({ sessionId: SESSION_ID, messageId: 'm2' });

    expect(dataOf(queryClient, unfilteredKey).map(s => s.id)).toEqual(['main-copy']);
    expect(dataOf(queryClient, optiKey).map(s => s.id)).toEqual(['opti-copy']);
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['sessions', 'own'] });
  });
});

describe('useOwnSessionCount', () => {
  it('reads the count endpoint, and a cached count survives a sessions cache write', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ data: { count: 3 } });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useOwnSessionCount(), { wrapper });

    await waitFor(() => expect(result.current.data).toBe(3));
    expect(get).toHaveBeenCalledWith('/api/sessions/count');
    // updateAllQueryData walks every ['sessions', ...] entry assuming a list shape; a number
    // cached under that prefix made `'pages' in 3` throw on every session write.
    expect(() =>
      updateSessionsQueryData(queryClient, 'write', { id: 's1', name: 'n' } as ISessionDocument)
    ).not.toThrow();
    expect(result.current.data).toBe(3);
    get.mockRestore();
  });
});

describe('useSubscribeToSession', () => {
  const renderSubscribe = (sessionId: string | null) => {
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    return renderHook(() => useSubscribeToSession(sessionId), { wrapper });
  };

  beforeEach(() => {
    vi.mocked(useSubscribeCollection).mockClear();
  });

  it('does not subscribe while the session id is a temporary optimistic id', () => {
    renderSubscribe('optimistic-session-abc');
    expect(useSubscribeCollection).toHaveBeenCalledWith('sessionmodels', null, expect.any(Function));
  });

  it('subscribes by _id once the session id is real', () => {
    const id = 'a'.repeat(24);
    renderSubscribe(id);
    expect(useSubscribeCollection).toHaveBeenCalledWith('sessionmodels', { _id: id }, expect.any(Function));
  });

  // The open notebook's realtime update used to land in the sidebar's cached search results, so a
  // no-match search listed it and hid the "No results" empty state.
  it('keeps an update to the open notebook out of a no-match sidebar search, and lists it with no search', () => {
    const id = 'b'.repeat(24);
    const queryClient = new QueryClient();
    const searchKey = ['sessions', 'own', 'zzqq-no-such-notebook', ''];
    const listKey = ['sessions', 'own', '', ''];
    for (const key of [searchKey, listKey]) {
      queryClient.setQueryData<InfiniteData<SessionsPage>>(key, {
        pages: [{ data: [], hasMore: false }],
        pageParams: [{ page: 1 }],
      });
    }
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    renderHook(() => useSubscribeToSession(id), { wrapper });
    const onSessionEvent = vi.mocked(useSubscribeCollection).mock.lastCall?.[2];

    onSessionEvent?.('update', { id, name: 'Bike chains', lastUpdated: new Date() } as ISessionDocument);

    const idsAt = (key: unknown[]) =>
      queryClient.getQueryData<InfiniteData<SessionsPage>>(key)?.pages[0]?.data.map(s => s.id);
    expect(onSessionEvent).toBeTypeOf('function');
    expect(idsAt(searchKey)).toEqual([]);
    expect(idsAt(listKey)).toEqual([id]);
  });
});

describe('useSubscribeToSessionQuests', () => {
  const key = ['quests', 'session', 's1'];
  type QuestPages = InfiniteData<{ data: IChatHistoryItemDocument[]; hasMore: boolean }>;
  const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
  const quest = (id: string, timestamp: string | Date, extra: Record<string, unknown> = {}) =>
    ({ id, sessionId: 's1', timestamp, ...extra }) as unknown as IChatHistoryItemDocument;
  const loaded = () => [quest('newest', at(30)), quest('oldest', new Date(at(10)))];

  const setup = (rows: IChatHistoryItemDocument[], hasMore = true) => {
    vi.mocked(useSubscribeCollection).mockClear();
    const queryClient = new QueryClient();
    queryClient.setQueryData<QuestPages>(key, {
      pages: [{ data: rows, hasMore }],
      pageParams: [{ page: 1 }],
    });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    renderHook(() => useSubscribeToSessionQuests('s1'), { wrapper });
    const onEvent = vi.mocked(useSubscribeCollection).mock.lastCall?.[2];
    return {
      send: (data: IChatHistoryItemDocument) => act(() => onEvent?.('update', data)),
      rows: () => queryClient.getQueryData<QuestPages>(key)?.pages[0].data ?? [],
      ids: () => queryClient.getQueryData<QuestPages>(key)?.pages[0].data.map(q => q.id),
      invalidated: () => queryClient.getQueryState(key)?.isInvalidated,
    };
  };

  it.each([
    ['newer than', at(40)],
    ['tied with', at(30)],
  ])('prepends a row %s the newest loaded one', (_, timestamp) => {
    const view = setup(loaded());
    view.send(quest('new', timestamp));
    expect(view.ids()).toEqual(['new', 'newest', 'oldest']);
    expect(view.invalidated()).toBe(false);
  });

  it.each([
    ['between the loaded rows', at(20)],
    ['tied with the oldest', at(10)],
  ])('refetches instead of prepending a row %s', (_, timestamp) => {
    const view = setup(loaded());
    view.send(quest('middle', timestamp));
    expect(view.ids()).toEqual(['newest', 'oldest']);
    expect(view.invalidated()).toBe(true);
  });

  it('ignores a row older than the loaded pages', () => {
    const view = setup(loaded());
    view.send(quest('ancient', at(1)));
    expect(view.ids()).toEqual(['newest', 'oldest']);
    expect(view.invalidated()).toBe(false);
  });

  it('refetches for an older row when the whole notebook is loaded', () => {
    const view = setup(loaded(), false);
    view.send(quest('ancient', at(1)));
    expect(view.ids()).toEqual(['newest', 'oldest']);
    expect(view.invalidated()).toBe(true);
  });

  it('creates the row when nothing is loaded', () => {
    const view = setup([]);
    view.send(quest('first', at(1)));
    expect(view.ids()).toEqual(['first']);
  });

  it('does not compare against an optimistic row stamped by a fast client clock', () => {
    const view = setup([quest('pending', at(59), { _optimistic: true }), ...loaded()]);
    view.send(quest('new', at(40)));
    expect(view.ids()).toEqual(['new', 'pending', 'newest', 'oldest']);
    expect(view.invalidated()).toBe(false);
  });

  it('updates a loaded row, however old', () => {
    const view = setup(loaded());
    view.send(quest('oldest', at(10), { prompt: 'edited' }));
    expect(view.rows()[1].prompt).toBe('edited');
    expect(view.invalidated()).toBe(false);
  });

  it.each([
    ['soft-deleted', quest('gone', at(40), { deletedAt: at(41) })],
    ['untimestamped', quest('gone', 'not a date')],
  ])('does not add an unloaded %s row', (_, data) => {
    const view = setup(loaded());
    view.send(data);
    expect(view.ids()).toEqual(['newest', 'oldest']);
    expect(view.invalidated()).toBe(false);
  });

  it('skips a page without a data array', () => {
    expect(placeLiveQuest({ pages: [{}, { data: loaded() }] }, quest('middle', at(20)))).toBe('refetch');
  });
});

describe('useUpdateSession attachment writes', () => {
  const session = (knowledgeIds: string[]) => ({ id: 's1', name: 'n', knowledgeIds }) as unknown as ISessionDocument;
  const add = (id: string) => ({ id: 's1', knowledgeIds: [id], knowledgeIdsMode: 'add' as const });

  const setup = () => {
    vi.mocked(updateSessionToServer).mockReset();
    vi.mocked(getSessionByIdFromServer).mockReset();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['sessions', 's1'], session([]));
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useUpdateSession(), { wrapper });
    const cached = () => queryClient.getQueryData<ISessionDocument>(['sessions', 's1'])?.knowledgeIds;
    return { result, cached };
  };

  it('caches a fresh read when overlapping writes answer out of order', async () => {
    const { result, cached } = setup();
    const answers: ((s: ISessionDocument) => void)[] = [];
    vi.mocked(updateSessionToServer).mockImplementation(() => new Promise(resolve => answers.push(resolve)));
    vi.mocked(getSessionByIdFromServer).mockResolvedValue(session(['a', 'b']));

    await act(async () => {
      const writes = [result.current.mutateAsync(add('a')), result.current.mutateAsync(add('b'))];
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1](session(['a', 'b']));
      await writes[1];
      answers[0](session(['a']));
      await writes[0];
    });

    expect(getSessionByIdFromServer).toHaveBeenCalledOnce();
    expect(cached()).toEqual(['a', 'b']);
  });

  it('does not re-read after a lone write', async () => {
    const { result, cached } = setup();
    vi.mocked(updateSessionToServer).mockResolvedValue(session(['a']));
    await act(async () => {
      await result.current.mutateAsync(add('a'));
    });
    expect(getSessionByIdFromServer).not.toHaveBeenCalled();
    expect(cached()).toEqual(['a']);
  });
});
