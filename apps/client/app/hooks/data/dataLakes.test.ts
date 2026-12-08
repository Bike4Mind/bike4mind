import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { BrowsePublicDataLakesResult, IDataLakeBatchSummary, PublicDataLakeSummary } from '@bike4mind/common';
import { RESEARCH_RUN_STALE_AFTER_MS } from '@bike4mind/common';
// Mocked below (vi.mock is hoisted); imported so the refusal-toast assertion can read the spy.
import { toast } from 'sonner';

/**
 * Offset paging for the public-lake discovery catalog. The regression this guards: `limit` used
 * to grow with each load-more (24 -> 48 -> 72), so the third click exceeded the route's max-limit
 * cap of 60 (pages/api/data-lakes/public.ts) and 422'd. `limit` must stay fixed and `offset` must
 * be what advances. 24 and 60 are deliberately literal here rather than imported from the hook /
 * the route - a self-referential assertion could not observe the regression.
 */

const apiGet = vi.fn();
const apiDelete = vi.fn();
const apiPost = vi.fn();
const apiPut = vi.fn();

/**
 * A rejection shaped the way axios actually rejects: `.message` is the generic status line and the
 * server's own reason lives at `response.data.error` (server/middlewares/errorHandler.ts). The
 * `isAxiosError` guard the hooks use keys off the `isAxiosError` flag, so this is the minimum
 * faithful shape. Mocking a bare `Error` whose `.message` is already the server text is what let an
 * earlier round of these tests pass with the extraction absent.
 */
const axiosRefusal = (status: number, serverMessage: string) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data: { error: serverMessage } },
  });
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    delete: (...args: unknown[]) => apiDelete(...args),
    post: (...args: unknown[]) => apiPost(...args),
    put: (...args: unknown[]) => apiPut(...args),
  },
}));
// dataLakes.ts value-imports these at module load for its OTHER hooks; useBrowsePublicDataLakes
// touches none of them, and AccountSelector alone would pull in MUI Joy plus two React contexts.
// The stub is callable (zustand-style) with a getState property: useDuplicatePrefixLake calls
// it as a selector hook, activeOrgId reads getState.
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
// `account.selected` defaults to none (personal scope); a test that needs an active org sets it
// and the top-level afterEach clears it.
const account = vi.hoisted(() => ({ selected: undefined as { id: string; personal: boolean } | undefined }));
vi.mock('@client/app/components/Credits/AccountSelector', () => {
  type State = { selectedAccount: typeof account.selected };
  const useSelectedAccount = (selector: (s: State) => unknown) => selector({ selectedAccount: account.selected });
  useSelectedAccount.getState = (): State => ({ selectedAccount: account.selected });
  return { useSelectedAccount };
});
afterEach(() => {
  account.selected = undefined;
});
vi.mock('@client/app/hooks/useGearsStatus', () => ({ invalidateGearsStatusWhileLocked: () => {} }));

import {
  researchAssistErrorText,
  __resetPurgingLakesForTests,
  INITIAL_REBUILD_POLL_STATE,
  nextRebuildPoll,
  rebuildBacklog,
  lakeMemoryPollInterval,
  LAKE_MEMORY_POLL_MS,
  activeBatchesPollInterval,
  ACTIVE_BATCHES_POLL_MS,
  IDLE_BATCHES_POLL_MS,
  useBrowsePublicDataLakes,
  useCleanupDataLake,
  useDataLakeFiles,
  useDataLakeSkippedFiles,
  useLakeConfigHistory,
  useDataLakeResearchRuns,
  useDataLakeSpend,
  useDuplicatePrefixLake,
  useGetDeletedDataLakes,
  useAddFileToDataLake,
  useRecordMembershipDecision,
  useRemoveFileFromDataLake,
  useReviewDataLakeProposal,
  useApplyTaxonomySuggestions,
  useRechunkDataLake,
  useSetLakeVisibility,
  useUpdateDataLake,
  useUpdateFallbackLakeSettings,
  useUndoLakeConfigChange,
  useArchiveDataLake,
  usePromoteDataLake,
  useGetTransitionalDataLakes,
  useRetryLakeLifecycle,
  useTransferLakeOwnership,
  useCancelLakeOwnershipOffer,
  useAcceptLakeOwnershipOffer,
  useDeclineLakeOwnershipOffer,
  usePurgeDataLakeDocument,
  useCreateDataLake,
  useReanalyzeTaxonomy,
  useDismissTaxonomy,
  useGrantLakeAccess,
  useRevokeLakeAccess,
  useReprocessFabFile,
  useScanDataLakeFindings,
  useRuleOnDataLakeFinding,
  useApplyCorpusAction,
  useLakeFileTags,
  useUnderChunkedCount,
  useGetDataLakesWithRetrievability,
  useGetScopedDataLakeTagCounts,
  useGetDataLakeTagCounts,
  useRefreshLakePickerReads,
  useGetDataLakeArticles,
  useDataLakeSlugPreview,
  useFollowDataLake,
  useUnfollowDataLake,
} from './dataLakes';
import { dataLakeKeys } from './dataLakeKeys';

const PAGE_SIZE = 24;

const summary = (id: string): PublicDataLakeSummary => ({
  id,
  slug: `lake-${id}`,
  name: `Lake ${id}`,
  fileTagPrefix: 'lake:',
  fileCount: 0,
  totalSizeBytes: 0,
  isOwn: false,
  canManage: false,
});

// api.get is axios-shaped, so the payload is double-nested: { data: { data, total } }.
const pageResponse = (count: number, total: number, startAt = 0): { data: BrowsePublicDataLakesResult } => ({
  data: {
    data: Array.from({ length: count }, (_, i) => summary(`lk${startAt + i}`)),
    total,
  },
});

const mountBrowse = (initialSearch = '') => {
  // A fresh client per mount - a shared one would serve the next test from cache and fire no request.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(({ search }: { search: string }) => useBrowsePublicDataLakes(search), {
    wrapper,
    initialProps: { search: initialSearch },
  });
};

const requestedUrls = (): string[] => apiGet.mock.calls.map(call => call[0] as string);
const paramsOf = (url: string) => new URL(url, 'http://test.local').searchParams;

// The only client path that opts into the retrievability label: drop the param and every row
// renders unlabeled (treated as searchable) while the consumer tests, which mock this hook, stay green.
describe('useGetDataLakesWithRetrievability', () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiGet.mockResolvedValue({ data: { data: [] } });
  });

  const mount = (sessionId: string | null) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const view = renderHook(() => useGetDataLakesWithRetrievability(sessionId), { wrapper });
    return { ...view, queryClient };
  };

  it('requests the labelled list scoped to the session, under the session-keyed query key', async () => {
    const { result, queryClient } = mount('sess-1');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes', {
      params: { includeRetrievability: 'true', sessionId: 'sess-1' },
    });
    expect(queryClient.getQueryState(dataLakeKeys.listWithRetrievability('sess-1'))?.status).toBe('success');
  });

  it('omits sessionId but keeps includeRetrievability with no session', async () => {
    const { result, queryClient } = mount(null);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes', { params: { includeRetrievability: 'true' } });
    expect(queryClient.getQueryState(dataLakeKeys.listWithRetrievability(null))?.status).toBe('success');
  });

  it('keeps the previous session rows while a new session id refetches, so the selection never empties', async () => {
    const rows = [{ id: 'a', name: 'A', retrievable: true }];
    apiGet.mockResolvedValueOnce({ data: { data: rows } });
    let release: (v: unknown) => void = () => {};
    apiGet.mockReturnValueOnce(new Promise(resolve => (release = resolve)));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result, rerender } = renderHook(({ sid }) => useGetDataLakesWithRetrievability(sid), {
      wrapper,
      initialProps: { sid: 'sess-1' as string | null },
    });
    await waitFor(() => expect(result.current.data).toEqual(rows));

    rerender({ sid: 'sess-2' });
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));
    expect(result.current.data).toEqual(rows);
    expect(result.current.isPlaceholderData).toBe(true);

    await act(async () => release({ data: { data: [{ ...rows[0], retrievable: false }] } }));
    await waitFor(() => expect(result.current.data?.[0]?.retrievable).toBe(false));
  });
});

// The server reads a REPEATED `lakeId` (pages/api/data-lakes/tag-counts.ts). A `set` or a
// comma-joined value would scope a multi-lake selection to its last lake, or to no lake at all.
describe('useGetScopedDataLakeTagCounts', () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiGet.mockResolvedValue({ data: { tagCounts: [] } });
  });

  const mount = (lakeIds: string[]) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useGetScopedDataLakeTagCounts('datalakes', lakeIds), { wrapper });
  };

  it('sends every selected lake as its own lakeId param', async () => {
    const { result } = mount(['lake-a', 'lake-b']);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/tag-counts?lakeId=lake-a&lakeId=lake-b');
  });

  it('fires no request for an empty selection', async () => {
    const { result } = mount([]);

    expect(result.current.fetchStatus).toBe('idle');
    expect(result.current.isLoading).toBe(false);
    expect(apiGet).not.toHaveBeenCalled();
  });
});

// The picker opening is the only refresh the Data Lake mode picker gets when no sync poll is mounted.
describe('useRefreshLakePickerReads', () => {
  it("marks the session's labelled lake list and the tag counts of its source stale, and nothing else under the lake prefix", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keys = {
      ownList: dataLakeKeys.listWithRetrievability('sess-1'),
      otherSessionList: dataLakeKeys.listWithRetrievability('sess-2'),
      plainList: dataLakeKeys.list,
      publicCatalog: dataLakeKeys.public(''),
      tagCounts: dataLakeKeys.tagCounts('datalakes'),
      scopedTagCounts: dataLakeKeys.tagCountsScoped('datalakes', ['lake-a']),
      otherSourceTagCounts: dataLakeKeys.tagCounts('opti'),
    };
    for (const key of Object.values(keys)) queryClient.setQueryData(key, { seeded: true });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useRefreshLakePickerReads('sess-1', 'datalakes'), { wrapper });

    act(() => result.current());

    const invalidated = (key: readonly unknown[]) => queryClient.getQueryState(key)?.isInvalidated;
    expect(invalidated(keys.ownList)).toBe(true);
    expect(invalidated(keys.tagCounts)).toBe(true);
    expect(invalidated(keys.scopedTagCounts)).toBe(true);
    expect(invalidated(keys.otherSourceTagCounts)).toBe(false);
    expect(invalidated(keys.otherSessionList)).toBe(false);
    expect(invalidated(keys.plainList)).toBe(false);
    expect(invalidated(keys.publicCatalog)).toBe(false);
  });

  it('with a panel scope also marks the scoped tag-count trees of its source stale', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keys = {
      panelTagCounts: dataLakeKeys.tagCounts('datalakes', 'panel'),
      scopedTagCounts: dataLakeKeys.tagCountsScoped('datalakes', ['lake-a']),
      otherSourceScoped: dataLakeKeys.tagCountsScoped('opti', ['lake-a']),
    };
    for (const key of Object.values(keys)) queryClient.setQueryData(key, { seeded: true });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useRefreshLakePickerReads('sess-1', 'datalakes', 'panel'), { wrapper });

    act(() => result.current());

    const invalidated = (key: readonly unknown[]) => queryClient.getQueryState(key)?.isInvalidated;
    expect(invalidated(keys.panelTagCounts)).toBe(true);
    expect(invalidated(keys.scopedTagCounts)).toBe(true);
    expect(invalidated(keys.otherSourceScoped)).toBe(false);
  });

  it('lets a lake list read already in flight finish rather than restarting it', async () => {
    apiGet.mockReset();
    apiGet.mockResolvedValueOnce({ data: { data: [{ id: 'a', name: 'New GitHub data lake' }] } });
    let release: (v: unknown) => void = () => {};
    apiGet.mockReturnValueOnce(new Promise(resolve => (release = resolve)));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(
      () => ({
        lakes: useGetDataLakesWithRetrievability('sess-1'),
        refresh: useRefreshLakePickerReads('sess-1', 'datalakes'),
      }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.lakes.data).toEqual([{ id: 'a', name: 'New GitHub data lake' }]));
    void result.current.lakes.refetch();
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));

    act(() => result.current.refresh());
    await act(async () => release({ data: { data: [{ id: 'a', name: 'acme/docs' }] } }));

    await waitFor(() => expect(result.current.lakes.data).toEqual([{ id: 'a', name: 'acme/docs' }]));
    expect(apiGet).toHaveBeenCalledTimes(2);
  });

  it('keys a missing session as the no-session list', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(dataLakeKeys.listWithRetrievability(null), []);
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useRefreshLakePickerReads(undefined, 'datalakes'), { wrapper });

    act(() => result.current());

    expect(queryClient.getQueryState(dataLakeKeys.listWithRetrievability(null))?.isInvalidated).toBe(true);
  });
});

describe('panel scope', () => {
  const wrapperFor = (queryClient: QueryClient): React.FC<{ children: React.ReactNode }> =>
    function Wrapper({ children }) {
      return React.createElement(QueryClientProvider, { client: queryClient }, children);
    };

  it('sends scope=panel on the list and tag counts, and keeps the manager read unscoped under its own key', async () => {
    apiGet.mockReset();
    apiGet.mockResolvedValue({ data: { data: [], tagCounts: [] } });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(
      () => ({
        panelList: useGetDataLakesWithRetrievability('s1', true, 'panel'),
        panelCounts: useGetDataLakeTagCounts('datalakes', 'panel'),
        managerCounts: useGetDataLakeTagCounts('datalakes'),
      }),
      { wrapper: wrapperFor(queryClient) }
    );
    await waitFor(() =>
      expect(result.current.managerCounts.isSuccess && result.current.panelCounts.isSuccess).toBe(true)
    );

    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes', {
      params: { includeRetrievability: 'true', sessionId: 's1', scope: 'panel' },
    });
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/tag-counts', { params: { scope: 'panel' } });
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/tag-counts', undefined);
    expect(queryClient.getQueryData(dataLakeKeys.tagCounts('datalakes', 'panel'))).toBeDefined();
    expect(queryClient.getQueryData(dataLakeKeys.tagCounts('datalakes'))).toBeDefined();
    expect(queryClient.getQueryCache().findAll({ queryKey: dataLakeKeys.tagCountsRoot })).toHaveLength(2);
  });

  it('the picker refresh marks the panel list and tree stale and leaves the manager ones alone', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keys = {
      panelList: dataLakeKeys.listWithRetrievability('s1', 'panel'),
      managerList: dataLakeKeys.listWithRetrievability('s1'),
      panelCounts: dataLakeKeys.tagCounts('datalakes', 'panel'),
      managerCounts: dataLakeKeys.tagCounts('datalakes'),
    };
    for (const key of Object.values(keys)) queryClient.setQueryData(key, { seeded: true });
    const { result } = renderHook(() => useRefreshLakePickerReads('s1', 'datalakes', 'panel'), {
      wrapper: wrapperFor(queryClient),
    });

    act(() => result.current());

    const stale = (key: readonly unknown[]) => queryClient.getQueryState(key)?.isInvalidated;
    expect(stale(keys.panelList)).toBe(true);
    expect(stale(keys.panelCounts)).toBe(true);
    expect(stale(keys.managerList)).toBe(false);
    expect(stale(keys.managerCounts)).toBe(false);
  });

  it('a follow invalidates the tag counts so the tree shows the lake at once', async () => {
    apiPost.mockReset();
    apiPost.mockResolvedValue({ data: {} });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(dataLakeKeys.tagCounts('datalakes', 'panel'), { seeded: true });
    queryClient.setQueryData(dataLakeKeys.tagCounts('opti'), { seeded: true });
    const { result } = renderHook(() => useFollowDataLake(), { wrapper: wrapperFor(queryClient) });

    await act(async () => {
      await result.current.mutateAsync({ id: 'lake-9', name: 'Public lake' });
    });

    expect(queryClient.getQueryState(dataLakeKeys.tagCounts('datalakes', 'panel'))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(dataLakeKeys.tagCounts('opti'))?.isInvalidated).toBe(true);
  });
});

it('sends selected lake ids with a leaf article request', async () => {
  apiGet.mockReset();
  apiGet.mockResolvedValue({ data: { data: [], total: 0, hasMore: false } });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);

  const { result } = renderHook(
    () => useGetDataLakeArticles({ tags: ['docs:alpha'], lakeId: ['lake-a', 'lake-b'], limit: 50 }, 'datalakes'),
    { wrapper }
  );
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  expect(apiGet).toHaveBeenCalledWith(
    '/api/data-lakes/articles?tags=docs%3Aalpha&lakeId=lake-a&lakeId=lake-b&limit=50'
  );
});

describe('useDataLakeFiles', () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiGet.mockResolvedValue({ data: { data: [], total: 0, hasMore: false } });
  });

  const mount = (params?: { tag?: string }) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useDataLakeFiles('lake-a', params), { wrapper });
  };

  // A bare `tags` key: axios writes an array as `tags[]`, which the route never reads.
  it('narrows the lake list to one folder with a plain tags param', async () => {
    const { result } = mount({ tag: 'docs:alpha' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/lake-a/articles', {
      params: { limit: 100, tags: 'docs:alpha' },
    });
  });

  it('sends no tag filter for the whole lake list', async () => {
    const { result } = mount();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/lake-a/articles', { params: { limit: 100 } });
  });
});

describe('useLakeConfigHistory', () => {
  const mountHistory = (limit?: number) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useLakeConfigHistory('lake_1', true, limit), { wrapper });
  };

  beforeEach(() => {
    apiGet.mockReset();
    apiGet.mockResolvedValue({ data: { data: { entries: [] } } });
  });

  it('asks for file rows alongside config rows', async () => {
    const { result } = mountHistory();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/lake_1/config-history', { params: { include: 'files' } });
  });

  it('keeps the limit alongside include=files', async () => {
    const { result } = mountHistory(25);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/lake_1/config-history', {
      params: { include: 'files', limit: 25 },
    });
  });
});

describe('useDataLakeSkippedFiles', () => {
  const skippedPage = (count: number, total: number, offset = 0) => ({
    data: {
      data: Array.from({ length: count }, (_, i) => ({
        id: `s${offset + i}`,
        name: `f${offset + i}`,
        reason: 'error',
      })),
      total,
      hasMore: offset + count < total,
    },
  });
  const mountSkipped = (enabled: boolean) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useDataLakeSkippedFiles('lake_1', enabled), { wrapper });
  };

  beforeEach(() => {
    apiGet.mockReset();
  });

  it('sends no request while disabled (non-managers)', async () => {
    const { result } = mountSkipped(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(apiGet).not.toHaveBeenCalled();
    expect(result.current.total).toBe(0);
  });

  it('pages by row offset and keeps the first page total', async () => {
    apiGet.mockResolvedValueOnce(skippedPage(25, 60)).mockResolvedValueOnce(skippedPage(25, 60, 25));
    const { result } = mountSkipped(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/lake_1/skipped-files', { params: { limit: 25, offset: 0 } });

    await act(async () => {
      await result.current.loadMore();
    });

    expect(apiGet).toHaveBeenLastCalledWith('/api/data-lakes/lake_1/skipped-files', {
      params: { limit: 25, offset: 25 },
    });
    await waitFor(() => expect(result.current.files).toHaveLength(50));
    expect(result.current.total).toBe(60);
    expect(result.current.hasMore).toBe(true);
  });
});

describe('useBrowsePublicDataLakes', () => {
  beforeEach(() => {
    // mockReset (not mockClear) so a previous test's mockResolvedValueOnce queue cannot leak.
    apiGet.mockReset();
    apiGet.mockResolvedValue(pageResponse(PAGE_SIZE, 100));
  });

  it('requests the first page at a fixed limit and offset 0', async () => {
    const { result } = mountBrowse('');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(requestedUrls()).toEqual(['/api/data-lakes/public?limit=24&offset=0']);
  });

  it('trims the search term and sends it as q', async () => {
    const { result } = mountBrowse('  sales  ');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(requestedUrls()[0]).toBe('/api/data-lakes/public?q=sales&limit=24&offset=0');
  });

  it('omits q entirely for a whitespace-only search', async () => {
    const { result } = mountBrowse('   ');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(paramsOf(requestedUrls()[0]).has('q')).toBe(false);
  });

  it('advances offset, not limit, on the second page', async () => {
    const { result } = mountBrowse('');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));
    expect(requestedUrls()[1]).toBe('/api/data-lakes/public?limit=24&offset=24');
  });

  it('keeps limit fixed across a deep load-more', async () => {
    apiGet
      .mockResolvedValueOnce(pageResponse(PAGE_SIZE, 100, 0))
      .mockResolvedValueOnce(pageResponse(PAGE_SIZE, 100, 24))
      .mockResolvedValueOnce(pageResponse(PAGE_SIZE, 100, 48));

    const { result } = mountBrowse('');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(3));

    const limits = requestedUrls().map(url => paramsOf(url).get('limit'));
    const offsets = requestedUrls().map(url => paramsOf(url).get('offset'));

    // The old bug summed the page size into `limit` (24 -> 48 -> 72), so the THIRD load-more blew
    // past the route's max of 60 (public.ts:12). Assert the cap itself, before the exact-equality
    // check below, so a regression fails on the real consequence rather than on equality alone.
    limits.forEach(limit => expect(Number(limit)).toBeLessThanOrEqual(60));
    expect(limits).toEqual(['24', '24', '24']);
    expect(offsets).toEqual(['0', '24', '48']);
  });

  it('stops paging once the loaded count reaches the total', async () => {
    apiGet.mockResolvedValue(pageResponse(10, 10));
    const { result } = mountBrowse('');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.hasNextPage).toBe(false);
    expect(apiGet).toHaveBeenCalledTimes(1);
  });

  it('restarts at offset 0 when the search term changes', async () => {
    const { result, rerender } = mountBrowse('');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));

    rerender({ search: 'sales' });
    // keepPreviousData holds the prior pages for a tick, so gate on the recorded request rather
    // than on result.current.data.
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(3));
    expect(requestedUrls()[2]).toBe('/api/data-lakes/public?q=sales&limit=24&offset=0');
  });
});

describe('useFollowDataLake / useUnfollowDataLake', () => {
  const setup = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const keys = () => invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    return { wrapper, keys };
  };

  it('follow POSTs and refreshes the lake list and every Discover search', async () => {
    const { wrapper, keys } = setup();
    apiPost.mockResolvedValueOnce({ data: { data: { followed: true } } });

    const { result } = renderHook(() => useFollowDataLake(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: 'lk1', name: 'Atlas' });
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lk1/follow');
    expect(keys()).toContain(JSON.stringify(dataLakeKeys.list));
    expect(keys()).toContain(JSON.stringify(dataLakeKeys.publicRoot));
  });

  it('unfollow DELETEs and refreshes the same queries', async () => {
    const { wrapper, keys } = setup();
    apiDelete.mockResolvedValueOnce({ data: { data: { followed: false } } });

    const { result } = renderHook(() => useUnfollowDataLake(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: 'lk1', name: 'Atlas' });
    });

    expect(apiDelete).toHaveBeenCalledWith('/api/data-lakes/lk1/follow');
    expect(keys()).toContain(JSON.stringify(dataLakeKeys.list));
    expect(keys()).toContain(JSON.stringify(dataLakeKeys.publicRoot));
  });

  it('publicRoot is a prefix of every per-search Discover key', () => {
    expect(dataLakeKeys.public('sales').slice(0, dataLakeKeys.publicRoot.length)).toEqual([...dataLakeKeys.publicRoot]);
  });
});

describe('useRemoveFileFromDataLake cache invalidation', () => {
  it('invalidates every tag-derived view, not just the lake file list', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiDelete.mockResolvedValueOnce({ data: { success: true, fileCount: 0, totalSizeBytes: 0 } });

    const { result } = renderHook(() => useRemoveFileFromDataLake('lake1'), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('f1');
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['dataLakeFiles', 'lake1']));
    expect(keys).toContain(JSON.stringify(['data-lakes']));
    // Removal drops the file's tags under the lake prefix, so the tag tree and the article
    // surfaces are stale too. Bare key prefixes: both are keyed by a source discriminator,
    // and a fully-specified key would refresh only one of the two surfaces.
    expect(keys).toContain(JSON.stringify(['dataLakeTagCounts']));
    expect(keys).toContain(JSON.stringify(['dataLakeArticles']));
    // The bare file-tags prefix, not ['file-tags','counts']: the tag list itself carries a
    // fileCount derived from the files holding each tag, and invalidating only the longer
    // key leaves that list stale. Prefix matching covers the counts endpoint too.
    expect(keys).toContain(JSON.stringify(['file-tags']));
  });

  it('offers Undo on the success toast, with an explicit long duration', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiDelete.mockResolvedValueOnce({ data: { success: true, fileCount: 0, totalSizeBytes: 0 } });

    const { result } = renderHook(() => useRemoveFileFromDataLake('lake1'), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('f1');
    });

    expect(toast.success).toHaveBeenCalledWith(
      'File removed from data lake.',
      expect.objectContaining({ duration: 15000, action: expect.objectContaining({ label: 'Undo' }) })
    );
  });

  it('posts Undo against the lake removed FROM, not the hook prop at click time (#2248)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiDelete.mockResolvedValueOnce({ data: { success: true, fileCount: 0, totalSizeBytes: 0 } });
    apiPost.mockResolvedValueOnce({ data: { success: true, fileCount: 1, totalSizeBytes: 10 } });

    // Mirrors DataLakeExplorer.tsx: the hook is built from a target that gets cleared (nulled) on
    // remove success, well before the toast's Undo is ever clicked.
    const { result, rerender } = renderHook(({ lakeId }) => useRemoveFileFromDataLake(lakeId), {
      wrapper,
      initialProps: { lakeId: 'lake1' as string | null },
    });
    await act(async () => {
      await result.current.mutateAsync('f1');
    });
    rerender({ lakeId: null }); // simulates the confirm dialog clearing its target

    const call = (toast.success as ReturnType<typeof vi.fn>).mock.calls.find(c => c[1]?.action?.label === 'Undo') as [
      string,
      { action: { onClick: () => void } },
    ];
    act(() => {
      call[1].action.onClick();
    });

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/files/f1'));
  });

  it('hands the Undo click the toast id, so the restore can replace that toast in place', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    // This describe block has no beforeEach, so toast.success' call history accumulates and the
    // sibling tests above have already raised Undo toasts of their own. Reset the three mocks this
    // test reads so the toast it picks up is unambiguously the one it just caused.
    const successMock = toast.success as ReturnType<typeof vi.fn>;
    successMock.mockReset();
    apiDelete.mockReset();
    apiPost.mockReset();
    successMock.mockReturnValue('removal-toast');
    apiDelete.mockResolvedValueOnce({ data: { success: true, fileCount: 0, totalSizeBytes: 0 } });
    apiPost.mockResolvedValueOnce({ data: { success: true, fileCount: 1, totalSizeBytes: 10 } });

    const { result } = renderHook(() => useRemoveFileFromDataLake('lake1'), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('f1');
    });

    const call = successMock.mock.calls.find(c => c[1]?.action?.label === 'Undo') as [
      string,
      { action: { onClick: () => void } },
    ];
    act(() => {
      call[1].action.onClick();
    });

    await waitFor(() =>
      expect(successMock).toHaveBeenCalledWith('File restored to data lake.', { id: 'removal-toast' })
    );
  });

  it("surfaces the server's refusal on a failed removal, not axios' status line", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
    apiDelete.mockReset();
    apiDelete.mockRejectedValueOnce(axiosRefusal(403, 'Only the creator can remove files from this data lake'));

    const { result } = renderHook(() => useRemoveFileFromDataLake('lake1'), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('f1').catch(() => {});
    });

    // Removal and restore fire from the same confirmation dialog, so this must not degrade to a
    // status code while the restore door reports the real reason.
    expect(toast.error).toHaveBeenCalledWith('Only the creator can remove files from this data lake');
  });

  it('does nothing extra when there is no dataLakeId to build an Undo affordance from', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiDelete.mockResolvedValueOnce({ data: { success: true, fileCount: 0, totalSizeBytes: 0 } });

    const { result } = renderHook(() => useRemoveFileFromDataLake(null), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('f1');
    });

    expect(toast.success).toHaveBeenCalledWith('File removed from data lake.');
  });
});

describe('useReviewDataLakeProposal cache invalidation', () => {
  const run = async (decision: 'approve' | 'decline' | 'restore') => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockResolvedValueOnce({ data: { data: { id: 'p1', title: 'Source' } } });

    const { result } = renderHook(() => useReviewDataLakeProposal('lake1'), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ proposalId: 'p1', decision });
    });
    return invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
  };

  it('approve refreshes the membership-derived caches the header count reads', async () => {
    const keys = await run('approve');
    expect(keys).toContain(JSON.stringify(['dataLakeTagCounts']));
    expect(keys).toContain(JSON.stringify(['data-lakes']));
    expect(keys).toContain(JSON.stringify(['dataLakeFiles', 'lake1']));
  });

  it('decline refreshes the lake list but not the membership-derived caches', async () => {
    const keys = await run('decline');
    expect(keys).toContain(JSON.stringify(['data-lakes']));
    expect(keys).not.toContain(JSON.stringify(['dataLakeTagCounts']));
  });

  it('restore refreshes the lake list but not membership caches', async () => {
    const keys = await run('restore');
    expect(keys).toContain(JSON.stringify(['data-lakes']));
    expect(keys).not.toContain(JSON.stringify(['dataLakeTagCounts']));
  });
});

describe('useUndoLakeConfigChange cache invalidation', () => {
  it('refreshes the proposal queue and research configs once the undo settles', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockResolvedValueOnce({ data: { data: { ok: true } } });

    const { result } = renderHook(() => useUndoLakeConfigChange('lake1'), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('evt1');
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(dataLakeKeys.proposalsOf('lake1')));
    expect(keys).toContain(JSON.stringify(dataLakeKeys.researchConfigs('lake1')));
    expect(keys).toContain(JSON.stringify(dataLakeKeys.configHistoryOf('lake1')));
  });
});

describe('useAddFileToDataLake', () => {
  it('posts against the lake id given per call, not a hook-level one', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockResolvedValueOnce({ data: { success: true, fileCount: 1, totalSizeBytes: 10 } });

    (toast.success as ReturnType<typeof vi.fn>).mockReset();

    const { result } = renderHook(() => useAddFileToDataLake(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ dataLakeId: 'lake1', fabFileId: 'f1' });
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/files/f1');
    // No `toastId` means no toast to replace, so the success handler must stay silent. Without this
    // control, deleting the `toastId !== undefined` guard would make a cold add announce "File
    // restored to data lake." - wrong copy - with every test still green.
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('invalidates the same membership-derived queries a removal does', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockResolvedValueOnce({ data: { success: true, fileCount: 1, totalSizeBytes: 10 } });

    const { result } = renderHook(() => useAddFileToDataLake(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ dataLakeId: 'lake1', fabFileId: 'f1' });
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['dataLakeFiles', 'lake1']));
    expect(keys).toContain(JSON.stringify(['data-lakes']));
  });

  /**
   * The Undo toast OUTLIVES the component that raised it: confirming a removal unmounts the shared
   * dialog on both wizard surfaces (DataLakeManagerPanel stops rendering DataLakeArticlePanel;
   * DataLakeViewer's ArticlePanel early-returns on a null file), while the toast sits on screen for
   * 15s. TanStack v5 dispatches per-`mutate()` callbacks only while the observer still has
   * listeners, so anything registered there fires for nobody once the hook unmounts - which is
   * exactly how a failed restore went completely silent. These two tests fail if the toast handling
   * moves back to per-call `mutate` options, and `renderHook` alone cannot catch that class: it
   * never unmounts.
   */
  it('surfaces SUCCESS from a mutation-level callback after the calling component unmounted', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    (toast.success as ReturnType<typeof vi.fn>).mockReset();
    apiPost.mockReset();
    apiPost.mockResolvedValueOnce({ data: { success: true, fileCount: 1, totalSizeBytes: 10 } });

    const { result, unmount } = renderHook(() => useAddFileToDataLake(), { wrapper });
    const restore = result.current.mutate;
    unmount();

    act(() => {
      restore({ dataLakeId: 'lake1', fabFileId: 'f1', toastId: 'undo-toast' });
    });

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('File restored to data lake.', { id: 'undo-toast' })
    );
  });

  it('surfaces FAILURE from a mutation-level callback after the calling component unmounted', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
    apiPost.mockReset();
    // An AxiosError, not a bare Error: axios sets `.message` to "Request failed with status code
    // N" and puts the server's reason at `response.data.error`, so a plain-Error mock would assert
    // a shape production never produces and would pass with the extraction removed.
    apiPost.mockRejectedValueOnce(axiosRefusal(403, 'Restore window has closed'));

    const { result, unmount } = renderHook(() => useAddFileToDataLake(), { wrapper });
    const restore = result.current.mutate;
    unmount();

    act(() => {
      restore({ dataLakeId: 'lake1', fabFileId: 'f1', toastId: 'undo-toast' });
    });

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Restore window has closed', { id: 'undo-toast' }));
  });

  it('still reports an error when there is no toast to replace (the cold-add caller)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
    apiPost.mockReset();
    apiPost.mockRejectedValueOnce(axiosRefusal(400, 'You do not have permission to add files to this data lake'));

    const { result } = renderHook(() => useAddFileToDataLake(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ dataLakeId: 'lake1', fabFileId: 'f1' }).catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith('You do not have permission to add files to this data lake', undefined);
  });
});

/**
 * The purge is queued, not done: POST .../lifecycle {action:'cleanup'} answers 202 and the sweep
 * runs in a background consumer, so GET /api/data-lakes/deleted still returns the lake for a
 * while afterwards. That is why these tests mock the endpoint to keep returning BOTH lakes - a
 * refetch on the purge path is guaranteed to see the pre-sweep truth and put the row back (#1487).
 */
describe('useRecordMembershipDecision', () => {
  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useRecordMembershipDecision(), { wrapper });
  };

  const decided = (removedFabFileIds: string[]) => ({
    data: {
      success: true,
      fileName: 'policy.md',
      decision: removedFabFileIds.length > 0 ? 'keep-newest' : 'keep-both',
      tier: 'fileName',
      bucket: 'differing',
      removedFabFileIds,
    },
  });

  beforeEach(() => {
    (toast.success as ReturnType<typeof vi.fn>).mockReset();
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
    apiPost.mockReset();
  });

  it('offers Undo on a replacement and restores EVERY copy the ruling removed', async () => {
    // The dialog's copy promises an Undo and the server already mints a restore record per removed
    // member; this toast is the only affordance that can spend them (see UNDO_TOAST_DURATION_MS -
    // there is no list route and no "recently removed" panel). A plain success toast here left a
    // destructive action with no way back for a non-owner.
    const successMock = toast.success as ReturnType<typeof vi.fn>;
    successMock.mockReturnValue('decision-toast');
    apiPost.mockResolvedValueOnce(decided(['old-1', 'old-2']));

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ dataLakeId: 'lake1', fileName: 'policy.md', decision: 'keep-newest' });
    });

    const call = successMock.mock.calls.find(c => c[1]?.action?.label === 'Undo') as [
      string,
      { action: { onClick: () => void } },
    ];
    expect(call[0]).toBe('Replaced: 2 older copies of "policy.md" left this lake.');

    apiPost.mockResolvedValue({ data: { success: true, fileCount: 1, totalSizeBytes: 10 } });
    act(() => {
      call[1].action.onClick();
    });

    // One restore per removed member - a single-file Undo would have stranded the rest.
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/files/old-1');
      expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/files/old-2');
    });
  });

  it('counts one replaced copy in the singular', async () => {
    apiPost.mockResolvedValueOnce(decided(['old-1']));

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ dataLakeId: 'lake1', fileName: 'policy.md', decision: 'keep-newest' });
    });

    expect((toast.success as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(
      'Replaced: 1 older copy of "policy.md" left this lake.'
    );
  });

  it('offers no Undo for keep-both, and does not call a group of three "both copies"', async () => {
    // QA hit a 3-copy group, where "both" reads as a miscount of what the ruling covered. There is
    // also nothing to undo: keep-both removes nothing, so no restore record exists to spend.
    apiPost.mockResolvedValueOnce(decided([]));

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ dataLakeId: 'lake1', fileName: 'policy.md', decision: 'keep-both' });
    });

    expect(toast.success).toHaveBeenCalledWith(
      'Kept every copy of "policy.md". You will not be asked again unless they change.'
    );
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});

describe('useCleanupDataLake queued purge', () => {
  const deletedLake = (id: string) => ({ id, name: `Lake ${id}`, fileTagPrefix: `${id}:` });
  const listing = (...ids: string[]) => ({ data: { data: ids.map(deletedLake) } });

  // The pending-purge map behind this behavior is module-scoped (session-scoped by design: it must
  // survive the Deleted section remounting), so it is reset per case below. Ids stay distinct per
  // case anyway, so a leak would show up as a wrong assertion rather than as passing by luck.
  const mountPurgeSurface = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const view = renderHook(() => ({ deleted: useGetDeletedDataLakes(true), cleanup: useCleanupDataLake() }), {
      wrapper,
    });
    return { ...view, queryClient, invalidate };
  };

  // Any refetch the purge triggers resolves immediately here, so one macrotask is enough for it
  // to have landed - which is what makes "it never happened" a real assertion rather than a race.
  const settle = () =>
    act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

  const deletedFetchCount = () => apiGet.mock.calls.filter(call => call[0] === '/api/data-lakes/deleted').length;

  beforeEach(() => {
    __resetPurgingLakesForTests();
    apiGet.mockReset();
    apiPost.mockReset();
    apiPost.mockResolvedValue({ data: { success: true, queued: true } });
  });

  it('removes the purged lake from the expanded list and keeps it gone', async () => {
    apiGet.mockResolvedValue(listing('lk1', 'lk2'));
    const { result, invalidate } = mountPurgeSurface();
    await waitFor(() => expect(result.current.deleted.data).toHaveLength(2));

    await act(async () => {
      await result.current.cleanup.mutateAsync('lk1');
    });
    await settle();

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lk1/lifecycle', { action: 'cleanup' });
    expect(result.current.deleted.data).toEqual([deletedLake('lk2')]);
    // Exactly the mount fetch: a second GET would have re-added the still-soft-deleted lk1.
    expect(deletedFetchCount()).toBe(1);
    // Was a blunt `not.toHaveBeenCalled()`. Its point was "this door refreshes nothing that could
    // re-add the row", and the config-history key it now invalidates cannot - so the assertion is
    // narrowed to the exhaustive list rather than dropped, keeping its real value: any FURTHER key
    // added to this onSuccess still has to be justified here.
    expect(invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey))).toEqual([
      JSON.stringify(['dataLakeConfigHistory', 'lk1']),
    ]);
  });

  it('brings the row back on the next fetch when the consumer releases a guard-refused purge (#1744)', async () => {
    // The case the server-side release exists to recover, and the one a prune that ALSO required
    // absence could never reach: the sweep's guard refused the purge, the consumer released the
    // lake back to 'deleted', so the server lists it again. A response from a request that started
    // after the purge is authoritative either way - still listed means released, and the row must
    // reappear rather than stay hidden in this tab until a full page reload.
    apiGet.mockResolvedValue(listing('lk9', 'lk10'));
    const { result, queryClient } = mountPurgeSurface();
    await waitFor(() => expect(result.current.deleted.data).toHaveLength(2));

    await act(async () => {
      await result.current.cleanup.mutateAsync('lk9');
    });
    await settle();
    expect(result.current.deleted.data).toEqual([deletedLake('lk10')]);

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['data-lakes', 'deleted'] });
    });
    await settle();
    expect(result.current.deleted.data).toEqual([deletedLake('lk9'), deletedLake('lk10')]);
  });

  it('invalidates no key that prefix-matches the deleted list', async () => {
    apiGet.mockResolvedValue(listing('lk3', 'lk4'));
    const { result, invalidate } = mountPurgeSurface();
    await waitFor(() => expect(result.current.deleted.data).toHaveLength(2));

    await act(async () => {
      await result.current.cleanup.mutateAsync('lk3');
    });
    await settle();

    // Literal keys on purpose (the parity convention of this file). ['data-lakes'] is the trap:
    // it PREFIX-matches ['data-lakes','deleted'], so invalidating the lake list here would
    // refetch the deleted list and undo the removal above just as surely as naming it directly.
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).not.toContain(JSON.stringify(['data-lakes']));
    expect(keys).not.toContain(JSON.stringify(['data-lakes', 'deleted']));
  });

  it('stays gone when a sibling mutation refetches the list before the sweep has run', async () => {
    // The realistic trigger: every other lake mutation invalidates dataLakeKeys.list, which
    // prefix-matches this key, and re-expanding the section refetches too. Since #1744 the accept
    // claims 'purging' BEFORE the route answers, so any refetch that starts after the mutation
    // resolves answers WITHOUT the lake - the row stays gone because the server says so, which is
    // what makes this survivable without the client map.
    apiGet.mockResolvedValueOnce(listing('lk5', 'lk6'));
    apiGet.mockResolvedValue(listing('lk6'));
    const { result, queryClient } = mountPurgeSurface();
    await waitFor(() => expect(result.current.deleted.data).toHaveLength(2));

    await act(async () => {
      await result.current.cleanup.mutateAsync('lk5');
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['data-lakes'] });
    });
    await settle();

    expect(deletedFetchCount()).toBe(2); // the refetch really happened
    expect(result.current.deleted.data).toEqual([deletedLake('lk6')]);
  });

  it('lets a fetch that was already in flight land, and still hides the purged row', async () => {
    // Ordering the other way round from the test above: a sibling mutation (e.g. restoring another
    // lake) has already started a refetch when the purge resolves. Cancelling that fetch would
    // revert the query to its pre-fetch snapshot and strand the OTHER lake under Deleted, so the
    // fetch is allowed to finish - the queryFn filter is what keeps the purged row hidden.
    let releaseInFlight = (_value: unknown) => {};
    const inFlight = new Promise(resolve => {
      releaseInFlight = resolve;
    });

    apiGet.mockResolvedValueOnce(listing('lk9', 'lk10')); // mount
    const { result, queryClient } = mountPurgeSurface();
    await waitFor(() => expect(result.current.deleted.data).toHaveLength(2));

    // A refetch starts and hangs. Its eventual answer reflects lk10 having been restored elsewhere.
    apiGet.mockImplementationOnce(async () => {
      await inFlight;
      return listing('lk9');
    });
    act(() => {
      void queryClient.invalidateQueries({ queryKey: ['data-lakes'] });
    });
    await waitFor(() => expect(deletedFetchCount()).toBe(2));

    // Purge lk9 while that fetch is still outstanding, then let it land.
    await act(async () => {
      await result.current.cleanup.mutateAsync('lk9');
    });
    await act(async () => {
      releaseInFlight(null);
      await settle();
    });

    // The in-flight answer was applied (lk10 is gone because it was restored), and lk9 stays hidden
    // even though that response still listed it.
    expect(result.current.deleted.data).toEqual([]);
  });

  it('filters a response from a request that predates the purge, and does not prune on it', async () => {
    // The map's ONE remaining job since #1744, and the only case the server cannot cover: a fetch
    // that STARTED before the accept and lands after it, carrying a payload that still names the
    // lake because the server had not claimed 'purging' yet when it was taken. That response must
    // be filtered and must NOT prune - it settles nothing about the sweep.
    let releaseStale = (_value: unknown) => {};
    const stale = new Promise(resolve => {
      releaseStale = resolve;
    });

    apiGet.mockResolvedValueOnce(listing('lk11', 'lk12')); // mount
    const { result, queryClient } = mountPurgeSurface();
    await waitFor(() => expect(result.current.deleted.data).toHaveLength(2));

    // In-flight fetch taken BEFORE the purge, so it still lists lk11 the way the pre-accept server
    // would have answered.
    apiGet.mockImplementationOnce(async () => {
      await stale;
      return listing('lk11', 'lk12');
    });
    act(() => {
      void queryClient.invalidateQueries({ queryKey: ['data-lakes'] });
    });
    await waitFor(() => expect(deletedFetchCount()).toBe(2));

    await act(async () => {
      await result.current.cleanup.mutateAsync('lk11');
    });
    await act(async () => {
      releaseStale(null);
      await settle();
    });

    // Filtered on arrival, and the id is still tracked: pruning on a pre-purge request would have
    // un-hidden a row whose purge had only just been accepted.
    expect(deletedFetchCount()).toBe(2);
    expect(result.current.deleted.data).toEqual([deletedLake('lk12')]);
  });

  it('stops suppressing a purged id once the server no longer lists it', async () => {
    // Self-prune, so the set cannot grow forever or hide a lake indefinitely. Second phase asserts
    // the id was genuinely dropped rather than suppressed for the rest of the session.
    apiGet.mockResolvedValue(listing('lk7', 'lk8'));
    const { result, queryClient } = mountPurgeSurface();
    await waitFor(() => expect(result.current.deleted.data).toHaveLength(2));

    await act(async () => {
      await result.current.cleanup.mutateAsync('lk7');
    });

    // Sweep finished: the endpoint stops listing lk7, which is what prunes it.
    apiGet.mockResolvedValue(listing('lk8'));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['data-lakes', 'deleted'] });
    });
    await waitFor(() => expect(result.current.deleted.data).toEqual([deletedLake('lk8')]));

    apiGet.mockResolvedValue(listing('lk7', 'lk8'));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['data-lakes', 'deleted'] });
    });
    await waitFor(() => expect(result.current.deleted.data).toHaveLength(2));
  });
});

describe('useDataLakeSpend isForbidden', () => {
  const mountSpend = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useDataLakeSpend('lake1', 30), { wrapper });
  };

  const axiosError = (status: number) => {
    const err = new Error(`request failed with status ${status}`) as Error & {
      isAxiosError: boolean;
      response: { status: number };
    };
    err.isAxiosError = true;
    err.response = { status };
    return err;
  };

  beforeEach(() => {
    apiGet.mockReset();
  });

  it('treats a 403 as forbidden', async () => {
    apiGet.mockRejectedValue(axiosError(403));
    const { result } = mountSpend();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.isForbidden).toBe(true);
  });

  // A transient 500 must not be treated as forbidden: retry:false means the Spend tab would
  // otherwise stay hidden until the query is invalidated, even though nothing is actually denied.
  it('does not treat a 500 as forbidden', async () => {
    apiGet.mockRejectedValue(axiosError(500));
    const { result } = mountSpend();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.isForbidden).toBe(false);
  });
});

describe('useDataLakeSlugPreview', () => {
  const mount = (name: string, enabled?: boolean) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return { queryClient, ...renderHook(() => useDataLakeSlugPreview(name, undefined, enabled), { wrapper }) };
  };

  beforeEach(() => {
    apiGet.mockReset().mockResolvedValue({ data: { slug: 'slug-1', tagPrefix: 'vendor-1:' } });
  });

  it('sends the active org and caches under the org-keyed slug-preview key', async () => {
    account.selected = { id: 'org-1', personal: false };
    const { queryClient, result } = mount('Vendor Contracts');

    await waitFor(() => expect(result.current.data).toEqual({ slug: 'slug-1', tagPrefix: 'vendor-1:' }));
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/slug-preview', {
      params: { name: 'Vendor Contracts', organizationId: 'org-1' },
    });
    expect(
      queryClient.getQueryCache().find({ queryKey: dataLakeKeys.slugPreview('Vendor Contracts', 'org-1') })
    ).toBeDefined();
  });

  it('omits organizationId entirely in personal scope', async () => {
    const { queryClient, result } = mount('Vendor Contracts');

    await waitFor(() => expect(result.current.data).toEqual({ slug: 'slug-1', tagPrefix: 'vendor-1:' }));
    const params = apiGet.mock.calls[0][1].params as Record<string, unknown>;
    expect(params).toEqual({ name: 'Vendor Contracts' });
    expect('organizationId' in params).toBe(false);
    expect(
      queryClient.getQueryCache().find({ queryKey: dataLakeKeys.slugPreview('Vendor Contracts', undefined) })
    ).toBeDefined();
  });

  it('makes no request while disabled', async () => {
    const { result } = mount('Vendor Contracts', false);

    await act(async () => {});
    expect(result.current.fetchStatus).toBe('idle');
    expect(apiGet).not.toHaveBeenCalled();
  });
});

describe('useDuplicatePrefixLake freshness', () => {
  it('refetches over a warm cache instead of trusting a stale list', async () => {
    const queryClient = new QueryClient();
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);

    // A display surface populated the cache moments ago with no colliding lake... (literal
    // key on purpose - the parity convention of this file)
    queryClient.setQueryData(['data-lakes'], []);
    // ...but a peer has since created one. The gate blocks the wizard's Next/Upload buttons,
    // so it must not trust the warm entry: its staleTime-0 override refetches on mount, and
    // the collision appears once the fresh list lands. With the list-surface defaults
    // (2 min staleTime) the warm read would be served as fresh and this test would time out.
    apiGet.mockResolvedValueOnce({
      data: { data: [{ id: 'lk1', name: 'Legal', fileTagPrefix: 'legal:', datalakeTag: 'datalake:legal' }] },
    });

    const { result } = renderHook(() => useDuplicatePrefixLake('legal:'), { wrapper });

    expect(result.current).toBeUndefined(); // the warm, collision-free list
    await waitFor(() => expect(result.current?.fileTagPrefix).toBe('legal:'));
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes');
  });
});

/**
 * What the badge counts as "still to drain". Extracted from the refetchInterval closure and tested
 * here for the same reason nextRebuildPoll is: the sum decides whether the panel polls at all, and a
 * wrong one is silent - the badge simply never ticks down.
 */
describe('rebuildBacklog', () => {
  it('sums both repairable populations, so a lake with only stale-space files still polls', () => {
    // The regression: keying the poll off underChunkedCount alone. Clicking Re-embed on a lake whose
    // chunk sizes are all fine leaves that count at 0, so polling never starts.
    expect(rebuildBacklog({ underChunkedCount: 0, staleEmbeddingSpaceCount: 7 })).toBe(7);
    expect(rebuildBacklog({ underChunkedCount: 3, staleEmbeddingSpaceCount: 7 })).toBe(10);
  });

  it('treats an unresolvable embedding space as nothing to drain, not as a backlog', () => {
    // null means the server could not resolve a space to compare against, so there is no wave to
    // wait on. Counting it as work would poll a rescan every 5s against a count that cannot move.
    expect(rebuildBacklog({ underChunkedCount: 0, staleEmbeddingSpaceCount: null })).toBe(0);
    expect(rebuildBacklog({ underChunkedCount: 2, staleEmbeddingSpaceCount: null })).toBe(2);
  });

  it('counts files still rebuilding, so the chip is refetched once their rebuild commits', () => {
    expect(rebuildBacklog({ underChunkedCount: 0, staleEmbeddingSpaceCount: 0, rebuildingCount: 4 })).toBe(4);
    expect(rebuildBacklog({ underChunkedCount: 1, staleEmbeddingSpaceCount: null, rebuildingCount: 4 })).toBe(5);
  });

  it('is zero before the status has loaded', () => {
    expect(rebuildBacklog(undefined)).toBe(0);
  });
});

/**
 * Rebuild badge poll cadence. This logic has now carried two consecutive defects - it stopped
 * polling before the work it reported on had finished, and then, once both counts were summed, it
 * could never stop at all - and both shipped because nothing executed it. nextRebuildPoll is pure
 * precisely so this file can.
 */
describe('nextRebuildPoll', () => {
  const start = INITIAL_REBUILD_POLL_STATE;

  it('backs off as the backlog grows', () => {
    expect(nextRebuildPoll(1, start).interval).toBe(5_000);
    expect(nextRebuildPoll(51, start).interval).toBe(15_000);
    expect(nextRebuildPoll(201, start).interval).toBe(30_000);
  });

  it('does not poll at the fast cadence on a backlog that is only rebuilds in flight', () => {
    // A file whose queue send was rejected keeps a fresh stamp and no error for the full 2h stale
    // window, so it is in the backlog and the badge has to keep polling - but nothing about it needs
    // watching every 5s, and each tick is a full lake rescan. Repairable work still sets the pace
    // when there is any, in flight or not.
    expect(nextRebuildPoll(1, start, 1).interval).toBe(30_000);
    expect(nextRebuildPoll(60, start, 60).interval).toBe(30_000);
    expect(nextRebuildPoll(1, start, 0).interval).toBe(5_000);
    expect(nextRebuildPoll(2, start, 1).interval).toBe(5_000);
    expect(nextRebuildPoll(60, start, 1).interval).toBe(15_000);
  });

  it('keeps a small repairable remainder beside a large wave at the slow cadence', () => {
    // Keying the size tiers off the remainder would drop these to a faster lane.
    expect(nextRebuildPoll(1001, start, 1000).interval).toBe(30_000);
    expect(nextRebuildPoll(60, start, 55).interval).toBe(15_000);
  });

  it('stops immediately when there was never a backlog to drain', () => {
    expect(nextRebuildPoll(0, start).interval).toBe(false);
  });

  it('TERMINATES after the backlog clears, even though a failed file keeps failedCount above zero', () => {
    // The regression this exists to catch: gating the loop on underChunkedCount + failedCount. A
    // permanently-failed file never retries on its own, so that sum is pinned above zero and the
    // panel polls a full lake rescan every 5s forever. The count alone must be the loop condition.
    let state = nextRebuildPoll(3, start).next; // a backlog was seen
    let polls = 0;
    let interval = nextRebuildPoll(0, state).interval;
    while (interval !== false) {
      polls += 1;
      expect(polls).toBeLessThan(100); // fails loudly rather than hanging if it never terminates
      state = nextRebuildPoll(0, state).next;
      interval = nextRebuildPoll(0, state).interval;
    }
    expect(polls).toBeGreaterThan(0); // but it did keep polling for a while first
  });

  it('keeps polling briefly after the backlog clears, so a late failure still lands', () => {
    // underChunkedCount drops when a wave is RESET, minutes before those chunk jobs finish.
    const state = nextRebuildPoll(3, start).next;
    expect(nextRebuildPoll(0, state).interval).not.toBe(false);
  });

  it('restarts the settle window when a new backlog appears', () => {
    let state = nextRebuildPoll(3, start).next;
    state = nextRebuildPoll(0, state).next; // one settle poll consumed
    expect(nextRebuildPoll(5, state).next.settlePolls).toBe(0);
  });
});

/**
 * The build door's poll predicate. Same reason nextRebuildPoll is tested here: an inline
 * `refetchInterval` lambda is executed by no test, so a wrong predicate ships green - and the wrong
 * one here is a 5s poll that never terminates.
 */
describe('lakeMemoryPollInterval', () => {
  it('polls while a lease is actually held', () => {
    expect(lakeMemoryPollInterval({ running: true, state: 'building' })).toBe(LAKE_MEMORY_POLL_MS);
  });

  // The bug the `running` split exists to prevent. A parked continuation cursor also reports
  // 'building', and nothing moves it, so keying off the state polled forever.
  it('does NOT poll a stalled build - state building, no live lease', () => {
    expect(lakeMemoryPollInterval({ running: false, state: 'building' })).toBe(false);
  });

  it('does not poll a settled or absent payload', () => {
    expect(lakeMemoryPollInterval({ running: false, state: 'current' })).toBe(false);
    expect(lakeMemoryPollInterval(undefined)).toBe(false);
  });
});

/**
 * Active-batches list poll cadence. Nothing else executes the `refetchInterval` closure, so a
 * wrong cadence ships green here or nowhere.
 */
describe('activeBatchesPollInterval', () => {
  /** Only the two fields the predicate reads; the summary type is far wider than this. */
  const batch = (overrides: Partial<IDataLakeBatchSummary>): IDataLakeBatchSummary =>
    ({ status: 'completed', ...overrides }) as IDataLakeBatchSummary;

  it('idles on no data and on an empty list', () => {
    expect(activeBatchesPollInterval(undefined)).toBe(IDLE_BATCHES_POLL_MS);
    expect(activeBatchesPollInterval([])).toBe(IDLE_BATCHES_POLL_MS);
  });

  // Literal on purpose, not sourced from the shared constants: a status dropped from
  // BATCH_NON_TERMINAL_STATUSES/TAXONOMY_NON_TERMINAL_STATUSES/BATCH_TERMINAL_STATUSES must fail here.
  it.each(['preparing', 'uploading', 'processing'] as const)('stays fast while batch status is %s', status => {
    expect(activeBatchesPollInterval([batch({ status })])).toBe(ACTIVE_BATCHES_POLL_MS);
  });

  it.each(['queued', 'analyzing', 'applying'] as const)('stays fast while taxonomyStatus is %s', taxonomyStatus => {
    expect(activeBatchesPollInterval([batch({ status: 'completed', taxonomyStatus })])).toBe(ACTIVE_BATCHES_POLL_MS);
  });

  it.each(['completed', 'completed_with_errors', 'failed', 'cancelled'] as const)(
    'idles when batch status is %s',
    status => {
      expect(activeBatchesPollInterval([batch({ status })])).toBe(IDLE_BATCHES_POLL_MS);
    }
  );

  it.each(['none', 'ready', 'applied', 'failed', 'dismissed'] as const)(
    'idles when taxonomyStatus is %s',
    taxonomyStatus => {
      expect(activeBatchesPollInterval([batch({ status: 'completed', taxonomyStatus })])).toBe(IDLE_BATCHES_POLL_MS);
    }
  );

  it('goes fast if ANY batch in a mixed list is still moving', () => {
    expect(
      activeBatchesPollInterval([
        batch({ status: 'completed', taxonomyStatus: 'ready' }),
        batch({ status: 'uploading' }),
      ])
    ).toBe(ACTIVE_BATCHES_POLL_MS);
  });
});

/**
 * A config write adds a history row, and the History tab renders in the same modal that submitted
 * it. `useUpdateDataLake` invalidated that key from the start; the rest of the config-writing doors
 * did not, and only got away with it because the history query pairs `staleTime: 0` with an
 * `enabled` toggle that flips on tab switch. That is an incidental refetch, not a guarantee -
 * raising staleTime or dropping the toggle would strand the row the owner just created. These pin
 * the invalidation itself.
 *
 * Each door is asserted twice, from one table: the lake it wrote IS invalidated, and the bare
 * `['dataLakeConfigHistory']` root is NOT. The second half is the half that cannot be dropped:
 * configHistory sits outside the `list` prefix precisely so a rename does not refetch every lake's
 * history (see dataLakeKeys.ts), and invalidating the root undoes that silently - nothing errors,
 * the UI stays correct, and the only symptom is every open lake history refetching on every
 * unrelated lake edit. A positive `toContain` check cannot see it, because a door that invalidated
 * BOTH the root and the scoped key would satisfy one.
 *
 * A new door that records a config-change row belongs in this table, not in a case of its own.
 *
 * The key is asserted as the literal `['dataLakeConfigHistory', 'lake1']` prefix rather than through
 * dataLakeKeys.configHistoryOf: building the expectation from the same helper the hook calls would
 * still pass if that helper's shape drifted away from what the query is actually keyed under.
 */
describe('config-history invalidation on the config-writing doors', () => {
  const mountWith = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return { wrapper, invalidate };
  };
  const invalidatedKeys = (invalidate: ReturnType<typeof vi.spyOn>) =>
    invalidate.mock.calls.map(call => JSON.stringify((call[0] as { queryKey?: unknown })?.queryKey));

  type ConfigWriteDoor = {
    name: string;
    /** Queues this door's response, mounts it, and runs the write against lake1. */
    drive: (wrapper: React.FC<{ children: React.ReactNode }>) => Promise<void>;
  };

  const doors: ConfigWriteDoor[] = [
    // The original writer of this key, and the shape the rest were measured against.
    {
      name: 'useUpdateDataLake',
      drive: async wrapper => {
        apiPut.mockResolvedValueOnce({ data: { id: 'lake1' } });
        const { result } = renderHook(() => useUpdateDataLake(), { wrapper });
        await act(async () => {
          await result.current.mutateAsync({ id: 'lake1', name: 'Renamed' });
        });
      },
    },
    // The static/registry lake's admin overlay. A different route and a different service from
    // useUpdateDataLake, but it records the same `update` action, so it owes the same invalidation.
    {
      name: 'useUpdateFallbackLakeSettings',
      drive: async wrapper => {
        apiPut.mockResolvedValueOnce({ data: { id: 'lake1' } });
        const { result } = renderHook(() => useUpdateFallbackLakeSettings(), { wrapper });
        await act(async () => {
          await result.current.mutateAsync({ id: 'lake1', groundingMode: 'retrieve' });
        });
      },
    },
    {
      name: 'useSetLakeVisibility',
      drive: async wrapper => {
        apiPost.mockResolvedValueOnce({ data: { id: 'lake1' } });
        const { result } = renderHook(() => useSetLakeVisibility(), { wrapper });
        await act(async () => {
          await result.current.mutateAsync({ id: 'lake1', visibility: 'public' });
        });
      },
    },
    // The ACCEPT door, not the offer door: an offer moves nothing and records nothing, so it owes
    // no history invalidation. Accepting applies the transfer through grant rows (no document field
    // moves), so the history row is the ONLY record the handover happened - and the recipient who
    // just accepted is the reader most likely to open History next.
    {
      name: 'useAcceptLakeOwnershipOffer',
      drive: async wrapper => {
        apiPost.mockResolvedValueOnce({ data: { data: { newOwnerUserId: 'u2', demotedUserIds: ['u1'] } } });
        const { result } = renderHook(() => useAcceptLakeOwnershipOffer(), { wrapper });
        await act(async () => {
          await result.current.mutateAsync({ offerId: 'o1', dataLakeId: 'lake1' });
        });
      },
    },
    {
      name: 'useGrantLakeAccess',
      drive: async wrapper => {
        apiPost.mockResolvedValueOnce({ data: { data: { principalId: 'u1', role: 'reader' } } });
        const { result } = renderHook(() => useGrantLakeAccess(), { wrapper });
        await act(async () => {
          await result.current.mutateAsync({ id: 'lake1', principalType: 'user', principalId: 'u1', role: 'reader' });
        });
      },
    },
    {
      name: 'useRevokeLakeAccess',
      drive: async wrapper => {
        apiDelete.mockResolvedValueOnce({ data: { data: { revoked: true } } });
        const { result } = renderHook(() => useRevokeLakeAccess(), { wrapper });
        await act(async () => {
          await result.current.mutateAsync({ id: 'lake1', principalType: 'user', principalId: 'u1' });
        });
      },
    },
    // One entry for all five lifecycle callers (archive/unarchive/restore/delete plus the
    // status-driven retry): they share `invalidateAfterLifecycle`, so the key and its scoping are
    // decided in one place and per-action cases would assert the same line five times.
    {
      name: 'a lifecycle action',
      drive: async wrapper => {
        apiPost.mockResolvedValueOnce({ data: { success: true } });
        const { result } = renderHook(() => useArchiveDataLake(), { wrapper });
        await act(async () => {
          await result.current.mutateAsync('lake1');
        });
      },
    },
    // The purge door builds its own onSuccess around the pending-purge suppression rather than going
    // through invalidateAfterLifecycle, which is how it missed this key while the other four
    // lifecycle actions had it. Inert in today's UI (a purge is accepted from the Deleted section,
    // History unmounted), so this pins the CONSISTENCY - and `purge` is the action least worth
    // special-casing, being the only audit record a purge leaves. Not reachable via the retry path
    // either: TransitionalRetryAction excludes it, so nothing else picks up the slack.
    {
      name: 'useCleanupDataLake',
      drive: async wrapper => {
        apiPost.mockResolvedValueOnce({ data: { success: true } });
        const { result } = renderHook(() => useCleanupDataLake(), { wrapper });
        await act(async () => {
          await result.current.mutateAsync('lake1');
        });
      },
    },
    // Purging one document is NOT lake-scoped (it invalidates the files and health ROOTS), which
    // makes it the door most likely to reach for the history root as well - but the config row it
    // can write comes from recomputeLakeStats' draft -> active flip on the purged-from lake alone.
    {
      name: 'usePurgeDataLakeDocument',
      drive: async wrapper => {
        apiPost.mockResolvedValueOnce({ data: { verified: true, chunksBefore: 3, chunksRemaining: 0 } });
        const { result } = renderHook(() => usePurgeDataLakeDocument('lake1'), { wrapper });
        await act(async () => {
          await result.current.mutateAsync('f1');
        });
      },
    },
    // Covers `invalidateLakeFileMembershipQueries`, shared with useAddFileToDataLake. Inert in
    // today's UI (these fire from the file wizard, where the History observer is unmounted), so it
    // pins the CONSISTENCY rather than a visible bug: every client path whose write can record a
    // config-history row invalidates that lake's history, with no per-path reasoning about which
    // ones currently matter.
    {
      name: 'a file removal',
      drive: async wrapper => {
        apiDelete.mockResolvedValueOnce({ data: { success: true, fileCount: 1, totalSizeBytes: 4 } });
        const { result } = renderHook(() => useRemoveFileFromDataLake('lake1'), { wrapper });
        await act(async () => {
          await result.current.mutateAsync('f1');
        });
      },
    },
  ];

  beforeEach(() => {
    // The api spies are module-scoped and shared, so an unconsumed `...Once` queued by a sibling
    // describe would otherwise answer this door's request instead of its own mock.
    apiPost.mockReset();
    apiPut.mockReset();
    apiDelete.mockReset();
  });

  // A purge writes module-scoped suppression state. Cleared here rather than inside the case so a
  // failing assertion cannot also strand 'lake1' for the cases that follow.
  afterEach(__resetPurgingLakesForTests);

  it.each(doors)("$name invalidates the written lake's history, and only that lake's", async ({ drive }) => {
    const { wrapper, invalidate } = mountWith();

    await drive(wrapper);

    const keys = invalidatedKeys(invalidate);
    expect(keys).toContain(JSON.stringify(['dataLakeConfigHistory', 'lake1']));
    expect(keys).not.toContain(JSON.stringify(['dataLakeConfigHistory']));
  });
});

describe('useDataLakeResearchRuns settle -> proposals invalidation', () => {
  // `startedAt` is not decoration: in-flight is age-bounded, and a `running` row without one reads as
  // abandoned - deliberately, since the server's query cannot match a missing field either. The real
  // API cannot produce that shape, because `claimForExecution` writes status and startedAt together.
  const runs = (status: string, startedAt: string = new Date().toISOString()) => [
    { id: 'run-1', status, startedAt, totals: { searchHits: 0, proposed: 0 } },
  ];

  const mount = (initialStatus: string, startedAt?: string) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiGet.mockResolvedValue({ data: { data: runs(initialStatus, startedAt) } });
    return { queryClient, invalidate, wrapper };
  };

  const invalidatedKeys = (invalidate: ReturnType<typeof vi.spyOn>) =>
    invalidate.mock.calls.map(call => JSON.stringify((call[0] as { queryKey?: unknown })?.queryKey));

  // The proposal queue is a SEPARATE surface mirroring what a run produced, and its tab carries a
  // count. Without this the reviewer sees "3 proposed" on the run and Proposals still reading (0).
  it('refreshes the review queue when a run stops being in flight', async () => {
    const { invalidate, wrapper } = mount('running');
    const { result, rerender } = renderHook(() => useDataLakeResearchRuns('lake-1'), { wrapper });
    await waitFor(() => expect(result.current.data?.[0].status).toBe('running'));

    apiGet.mockResolvedValue({ data: { data: runs('completed') } });
    await act(async () => {
      await result.current.refetch();
    });
    rerender();

    await waitFor(() => {
      const keys = invalidatedKeys(invalidate);
      expect(keys).toContain(JSON.stringify(['dataLakeProposals', 'lake-1']));
      // The configs too (#3292): `lastRunAt` is stamped at START and needs no help here, but
      // `lastScheduledOutcome` is written at SETTLE, and there is no other client event to hang
      // that refetch on.
      expect(keys).toContain(JSON.stringify(['dataLakeResearchConfigs', 'lake-1']));
    });
  });

  // Edge-triggered, not level-triggered: the poll runs every few seconds while a run is in flight,
  // and invalidating the queue on each unchanged tick would refetch the reviewer's list under them.
  it('does not invalidate while the run is merely still running', async () => {
    const { invalidate, wrapper } = mount('running');
    const { result, rerender } = renderHook(() => useDataLakeResearchRuns('lake-1'), { wrapper });
    await waitFor(() => expect(result.current.data?.[0].status).toBe('running'));

    await act(async () => {
      await result.current.refetch();
    });
    rerender();

    expect(invalidatedKeys(invalidate)).not.toContain(JSON.stringify(['dataLakeProposals', 'lake-1']));
  });

  // Opening the tab on an already-finished history is not a settle. Firing there would invalidate
  // the queue on every mount, which is exactly the refetch loop the tab-gated `enabled` avoids.
  it('does not invalidate when the history was already settled on arrival', async () => {
    const { invalidate, wrapper } = mount('completed');
    const { result } = renderHook(() => useDataLakeResearchRuns('lake-1'), { wrapper });
    await waitFor(() => expect(result.current.data?.[0].status).toBe('completed'));

    expect(invalidatedKeys(invalidate)).not.toContain(JSON.stringify(['dataLakeProposals', 'lake-1']));
  });

  // A hard-killed run keeps `running` forever, because its catch never executed. Past the stale bound
  // it is not a run in progress, so there is no in-flight edge to fall off: this is the same
  // transition as the first case in this block, and it must NOT invalidate. That difference is the
  // whole point of the bound - otherwise the tab polls every 5s for the life of the session.
  it('does not settle off a running row that was already past the stale bound', async () => {
    const stale = new Date(Date.now() - (RESEARCH_RUN_STALE_AFTER_MS + 60_000)).toISOString();
    const { invalidate, wrapper } = mount('running', stale);
    const { result, rerender } = renderHook(() => useDataLakeResearchRuns('lake-1'), { wrapper });
    await waitFor(() => expect(result.current.data?.[0].status).toBe('running'));

    apiGet.mockResolvedValue({ data: { data: runs('completed') } });
    await act(async () => {
      await result.current.refetch();
    });
    rerender();

    expect(invalidatedKeys(invalidate)).not.toContain(JSON.stringify(['dataLakeProposals', 'lake-1']));
  });
});

describe('useRechunkDataLake cache invalidation', () => {
  it('refreshes lake HEALTH too, not just the rebuild badge', async () => {
    // A rebuild mass-mutates the exact per-file rollups health is computed from. The health query has
    // no refetchInterval and refetchOnWindowFocus:false, and its observer stays mounted while the
    // panel re-renders, so staleTime alone never refreshes it. Without this invalidation the badge
    // sits frozen for the whole rebuild while the "to rebuild" chip ticks to zero beside it - which
    // reads as "the rebuild accomplished nothing". The other two lake mutations already do both.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockResolvedValueOnce({ data: { detected: 2, enqueued: 2, remaining: 0 } });

    const { result } = renderHook(() => useRechunkDataLake('lake1'), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(undefined);
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['dataLakeHealth', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeRebuildStatus', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeFiles', 'lake1']));
  });
});

describe('useRechunkDataLake paused refusal (#2223)', () => {
  // The toast spies are module-level and shared across this file, so both assertions below
  // ("the other toast was NOT called") need a clean slate.
  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.warning).mockClear();
  });

  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useRechunkDataLake('lake1'), { wrapper });
  };

  it('warns that nothing was rebuilt, instead of a green success claiming the opposite', async () => {
    // The paused arm also returns enqueued: 0, so on the counts alone it is indistinguishable from
    // "nothing to do" - and it fell through to toast.success('All files are already chunked into
    // passages.'). That claim is not merely uninformative but FALSE: the server-side gate only runs
    // when at least one file was detected, so `detected` is always >= 1 here.
    apiPost.mockResolvedValueOnce({ data: { detected: 12, enqueued: 0, remaining: 12, outcome: 'paused' } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync(undefined);
    });

    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('paused'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('still reports a genuine nothing-to-do as a success', async () => {
    // The arm the paused case used to be confused with must keep its own wording.
    apiPost.mockResolvedValueOnce({ data: { detected: 0, enqueued: 0, remaining: 0 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync(undefined);
    });

    expect(toast.success).toHaveBeenCalledWith('All files are already chunked into passages.');
    expect(toast.warning).not.toHaveBeenCalled();
  });
});

describe('useRechunkDataLake: enqueued 0 on a non-empty detection', () => {
  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.warning).mockClear();
  });

  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useRechunkDataLake('lake1'), { wrapper });
  };

  it('warns rather than calling the lake clean when the re-embed wave queued nothing', async () => {
    // The reset deletes a wave's passages BEFORE any send, so a run whose sends all failed returns
    // this shape after emptying the files it names. Keyed on `enqueued` alone, the owner was told
    // every file was already in the current space at the one moment that was least true.
    apiPost.mockResolvedValueOnce({ data: { detected: 7, enqueued: 0, remaining: 7 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ select: 'stale-embedding-space' });
    });

    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('none were queued'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps the reassuring re-embed wording for a genuinely empty detection', async () => {
    apiPost.mockResolvedValueOnce({ data: { detected: 0, enqueued: 0, remaining: 0 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ select: 'stale-embedding-space' });
    });

    expect(toast.success).toHaveBeenCalledWith('Every file in this lake is already in the current embedding space.');
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('warns on the passages wave too, where the same all-sends-failed shape arrives', async () => {
    apiPost.mockResolvedValueOnce({ data: { detected: 5, enqueued: 0, remaining: 5 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync(undefined);
    });

    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('none were queued'));
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('useUnderChunkedCount: the unresolvable-space discriminator', () => {
  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useUnderChunkedCount('lake1'), { wrapper });
  };

  beforeEach(() => {
    apiGet.mockReset();
  });

  it('carries a server-reported FALSE through, so the panel can say the space is unknown', async () => {
    apiGet.mockResolvedValue({
      data: { underChunkedCount: 0, failedCount: 0, staleEmbeddingSpaceCount: null, embeddingSpaceResolved: false },
    });
    const { result } = mount();
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data?.embeddingSpaceResolved).toBe(false);
  });

  it('maps an ABSENT field to null, not false - an older server is a deploy skew, not a diagnosis', async () => {
    // The whole point of the field. `?? false` here would light the advisory for every owner on
    // the planet during any rolling deploy, which is the false positive the panel's `?? 0` was
    // originally written to avoid.
    apiGet.mockResolvedValue({ data: { underChunkedCount: 0, failedCount: 0, staleEmbeddingSpaceCount: null } });
    const { result } = mount();
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data?.embeddingSpaceResolved).toBeNull();
  });

  it('carries the mid-rebuild count, and reads an older server that omits it as 0', async () => {
    apiGet.mockResolvedValueOnce({
      data: { underChunkedCount: 0, failedCount: 0, rebuildingCount: 2, staleEmbeddingSpaceCount: 0 },
    });
    const first = mount();
    await waitFor(() => expect(first.result.current.data).toBeDefined());
    expect(first.result.current.data?.rebuildingCount).toBe(2);

    apiGet.mockResolvedValueOnce({ data: { underChunkedCount: 0, failedCount: 0, staleEmbeddingSpaceCount: 0 } });
    const second = mount();
    await waitFor(() => expect(second.result.current.data).toBeDefined());
    expect(second.result.current.data?.rebuildingCount).toBe(0);
  });
});

// Executes the hook's refetchInterval closure: a backlog of only in-flight rebuilds (what one
// rejected queue send leaves behind) must stay on the slow lane for the whole stale window.
describe('useUnderChunkedCount poll cadence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useUnderChunkedCount('lake1'), { wrapper });
  };

  it('refetches an in-flight-only backlog on the slow lane, not the 5s one', async () => {
    apiGet.mockResolvedValue({
      data: { underChunkedCount: 0, failedCount: 0, rebuildingCount: 1, staleEmbeddingSpaceCount: 0 },
    });
    mount();

    await vi.advanceTimersByTimeAsync(0);
    expect(apiGet).toHaveBeenCalledTimes(1);

    // Dropping the third argument (its default is 0) puts this on the 5s lane and refetches here.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(apiGet).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(25_000);
    expect(apiGet).toHaveBeenCalledTimes(2);
  });
});

describe('useTransferLakeOwnership cache invalidation', () => {
  it('refreshes the picker and the access view - the pending offer is read from the picker', async () => {
    // The offer moves no ownership, so the lake LIST is deliberately left alone: nothing a manager
    // can do has changed. The picker query is what the dialog re-reads to render "waiting on X".
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockResolvedValueOnce({ data: { offer: { id: 'o1' } } });

    const { result } = renderHook(() => useTransferLakeOwnership(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: 'lake1', newOwnerUserId: 'u9' });
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/transfer-ownership', { newOwnerUserId: 'u9' });
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'access', 'lake1']));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'ownership-candidates', 'lake1']));
  });

  it("surfaces the server refusal text, not axios's generic status message", async () => {
    // These 400s are the actionable kind ("name another member"), and the modal keeps the dialog
    // open on failure - so the toast is the only thing telling the manager what to do differently.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 400'), {
        isAxiosError: true,
        response: { data: { error: 'An organization admin cannot transfer a data lake to themselves' } },
      })
    );

    const { result } = renderHook(() => useTransferLakeOwnership(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync({ id: 'lake1', newOwnerUserId: 'self' })).rejects.toThrow();
    });

    expect(toast.error).toHaveBeenCalledWith('An organization admin cannot transfer a data lake to themselves');
  });

  it('refreshes the picker on a FAILED offer too, so a stale pending state cannot stick', async () => {
    // Finding 5: a refusal can mean the dialog's cached state is stale ("already has a pending
    // offer", the offer was cancelled elsewhere). Only invalidating on success left dead controls.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockRejectedValueOnce(new Error('This data lake already has a pending ownership offer'));

    const { result } = renderHook(() => useTransferLakeOwnership(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync({ id: 'lake1', newOwnerUserId: 'u9' })).rejects.toThrow();
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'ownership-candidates', 'lake1']));
  });
});

describe('useCancelLakeOwnershipOffer', () => {
  it('DELETEs the pending offer and refreshes the picker that renders it', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiDelete.mockResolvedValueOnce({ data: { offer: { id: 'o1', status: 'cancelled' } } });

    const { result } = renderHook(() => useCancelLakeOwnershipOffer(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: 'lake1' });
    });

    expect(apiDelete).toHaveBeenCalledWith('/api/data-lakes/lake1/transfer-ownership');
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'ownership-candidates', 'lake1']));
  });

  it('refreshes the picker on a FAILED cancel too', async () => {
    // The recipient may have accepted just before the offerer clicked Cancel: the 404 must refresh
    // the stale "Cancel offer" state rather than leave a button that can never succeed.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiDelete.mockRejectedValueOnce(new Error('This data lake has no pending ownership offer'));

    const { result } = renderHook(() => useCancelLakeOwnershipOffer(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync({ id: 'lake1' })).rejects.toThrow();
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'ownership-candidates', 'lake1']));
  });
});

describe('useAcceptLakeOwnershipOffer cache invalidation', () => {
  it('refreshes the offers list, the lake list and the access view - ownership decides canManage', async () => {
    // Accepting DOES move ownership, so the lake list matters: controls that were the actor's may
    // legitimately vanish, and the manager's own banner entry is gone.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockResolvedValueOnce({ data: { data: { newOwnerUserId: 'u9', demotedUserIds: ['u1'] } } });

    const { result } = renderHook(() => useAcceptLakeOwnershipOffer(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ offerId: 'o1', dataLakeId: 'lake1' });
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/ownership-offers/o1/accept');
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'ownership-offers']));
    expect(keys).toContain(JSON.stringify(['data-lakes']));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'access', 'lake1']));
  });

  it('refreshes the offers and the lake on a FAILED accept too', async () => {
    // An expired or stale offer fails the accept; the banner must drop it rather than keep offering
    // something the server will keep refusing.
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockRejectedValueOnce(new Error('This ownership offer has expired'));

    const { result } = renderHook(() => useAcceptLakeOwnershipOffer(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync({ offerId: 'o1', dataLakeId: 'lake1' })).rejects.toThrow();
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'ownership-offers']));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'access', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeConfigHistory', 'lake1']));
  });
});

describe('useDeclineLakeOwnershipOffer', () => {
  it('POSTs the decline and refreshes only the offers list', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockResolvedValueOnce({ data: { data: { id: 'o1', status: 'declined' } } });

    const { result } = renderHook(() => useDeclineLakeOwnershipOffer(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ offerId: 'o1' });
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/ownership-offers/o1/decline');
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'ownership-offers']));
    // Nothing changed hands, so the lake list is NOT refetched for a decline.
    expect(keys).not.toContain(JSON.stringify(['data-lakes']));
  });

  it('refreshes the offers list on a FAILED decline too', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    apiPost.mockRejectedValueOnce(new Error('This ownership offer is no longer open'));

    const { result } = renderHook(() => useDeclineLakeOwnershipOffer(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync({ offerId: 'o1' })).rejects.toThrow();
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'ownership-offers']));
  });
});

describe('useApplyTaxonomySuggestions result toast (#2093)', () => {
  // These branches produce the only sentence the user ever sees about an apply, and the batch is
  // 'applied' afterwards - apply requires 'ready' and re-analyze requires 'ready'|'failed', so
  // there is no in-product route back. A wrong message here is the user's last word on the batch.
  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useApplyTaxonomySuggestions('b1'), { wrapper });
  };

  // toast.* are module-level spies shared across this file, so calls accumulate without this.
  // apiPost is reset too, matching the sibling describes: every case here queues a
  // mockResolvedValueOnce, and one left unconsumed would shift the queue into an unrelated test.
  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.warning).mockClear();
    apiPost.mockReset();
  });

  it('does not claim "already up to date" when files silently lost their CAS check', async () => {
    // The review defect: 7 files already carried the tags and 3 needed them, but a concurrent tag
    // edit made all 3 miss. Reading only filesUpdated/unchanged renders a green "Tags already up to
    // date on 7 files" - an affirmative claim of completeness on a batch where 3 files were never
    // tagged, and the user cannot retry.
    apiPost.mockResolvedValueOnce({ data: { success: true, filesUpdated: 0, unchanged: 7, skipped: 3 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync([]);
    });

    expect(toast.success).not.toHaveBeenCalled();
    expect(vi.mocked(toast.warning).mock.calls[0][0]).toBe(
      'Tags already up to date on 7 files. 3 files could not be updated - changed while applying.'
    );
  });

  it('still reports a clean idempotent re-apply as a plain success', async () => {
    // The guard on the fix above: suppressing the false completeness claim must not turn the
    // genuine "nothing needed changing" case into a warning.
    apiPost.mockResolvedValueOnce({ data: { success: true, filesUpdated: 0, unchanged: 3, skipped: 0 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync([]);
    });

    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Tags already up to date on 3 files');
  });

  it('reports the split when some files were tagged and others already had them', async () => {
    apiPost.mockResolvedValueOnce({ data: { success: true, filesUpdated: 2, unchanged: 1, skipped: 0 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync([]);
    });

    expect(toast.success).toHaveBeenCalledWith('Tags applied to 2 files, 1 file already up to date');
  });

  it('falls through to the plain success arm when the server omits skipped (rolling deploy)', async () => {
    // A client on this build against a server that has not shipped these fields yet. BOTH are
    // absent, because `unchanged` and `skipped` shipped in the same service commit - a fixture
    // keeping `unchanged: 0` models a payload no server ever sends, which is what made this case
    // pass for the wrong reason.
    apiPost.mockResolvedValueOnce({ data: { success: true, filesUpdated: 4 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync([]);
    });

    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Tags applied to 4 files');
  });

  it('survives an old server that omits the fields and matched nothing', async () => {
    // `filesUpdated: 0` is the one old-server shape where the `?? 0` defaulting is observable at
    // all: without it, `unchanged === 0` is false against undefined, the first arm is skipped, and
    // the next one formats undefined. The fixture above uses `filesUpdated: 4`, which takes the
    // last arm and never touches either field.
    apiPost.mockResolvedValueOnce({ data: { success: true, filesUpdated: 0 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync([]);
    });

    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('No files matched these tags');
  });

  it('does not claim nothing matched when every emitted op lost its race', async () => {
    // Files matched - all of them lost the CAS check. Gating only the first arm on `skipped` moves
    // the false claim to the second one ("already up to date on 0 files"), so this pins the message
    // rather than the arm.
    apiPost.mockResolvedValueOnce({ data: { success: true, filesUpdated: 0, unchanged: 0, skipped: 3 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync([]);
    });

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith('3 files could not be updated - changed while applying.');
  });

  it('says nothing matched rather than "applied to 0 files" when the batch produced no ops', async () => {
    // A batch where no file matches any accepted tag emits no ops and counts no `unchanged`, so the
    // old plain arm claimed an application that did not happen.
    apiPost.mockResolvedValueOnce({ data: { success: true, filesUpdated: 0, unchanged: 0, skipped: 0 } });

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync([]);
    });

    expect(toast.success).toHaveBeenCalledWith('No files matched these tags');
  });
});

describe('usePurgeDataLakeDocument', () => {
  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return { invalidate, ...renderHook(() => usePurgeDataLakeDocument('lake1'), { wrapper }) };
  };

  beforeEach(() => {
    apiPost.mockReset();
    vi.mocked(toast.error).mockClear();
  });

  it('invalidates by ROOT prefix, because the destruction is not lake-scoped', async () => {
    apiPost.mockResolvedValueOnce({
      data: { verified: true, chunksBefore: 3, chunksRemaining: 0 },
    });
    const { invalidate, result } = mount();
    await act(async () => {
      await result.current.mutateAsync('f1');
    });

    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    // Not ['dataLakeFiles','lake1'] / ['dataLakeHealth','lake1']: every OTHER lake that held the
    // document loses a file and the chunk rollups health is computed from, not just this one.
    expect(keys).toContain(JSON.stringify(['dataLakeFiles']));
    expect(keys).toContain(JSON.stringify(['dataLakeHealth']));
    expect(keys).toContain(JSON.stringify(['dataLakeTagCounts']));
    expect(keys).toContain(JSON.stringify(['dataLakeArticles']));
    expect(keys).toContain(JSON.stringify(['file-tags']));
    // The document leaves the owner's Files list too, so that cache is stale as well.
    expect(keys).toContain(JSON.stringify(['fabFiles']));
    // Scoped to the purged-FROM lake: a purge can move its rebuild badge and, via
    // recomputeLakeStats' draft -> active flip, write a config-history row.
    expect(keys).toContain(JSON.stringify(['dataLakeRebuildStatus', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeConfigHistory', 'lake1']));
  });

  it('reports a moderation hold without calling it a failed deletion', async () => {
    vi.mocked(toast.warning).mockClear();
    apiPost.mockResolvedValueOnce({ data: { verified: false, heldForModeration: true, chunksRemaining: 3 } });
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync('f1');
    });

    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(
      'Kept under moderation hold: the document and its stored copies were preserved.'
    );
  });

  it("surfaces the server's refusal, not axios' status line, on the irreversible door", async () => {
    // A mid-sweep failure is exactly where "Request failed with status code 500" cannot tell the
    // owner whether their document is half destroyed.
    apiPost.mockRejectedValueOnce(axiosRefusal(400, "Only the file's owner can permanently delete this document"));
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync('f1').catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith("Only the file's owner can permanently delete this document");
  });
});

describe('the needs-attention list and its retry', () => {
  const mountWith = () => {
    // The api spies are module-scoped and shared, so a "never posted" assertion below would
    // otherwise read a sibling case's call.
    apiGet.mockClear();
    apiPost.mockClear();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return { wrapper, invalidate };
  };
  const invalidatedKeys = (invalidate: ReturnType<typeof vi.spyOn>) =>
    invalidate.mock.calls.map(call => JSON.stringify((call[0] as { queryKey?: unknown })?.queryKey));

  it('reads the transitional route and unwraps the data envelope', async () => {
    const { wrapper } = mountWith();
    const row = {
      id: 'stuck',
      name: 'Stuck',
      slug: 'stuck',
      fileTagPrefix: 'st:',
      status: 'archiving',
      retryAction: 'archive',
    };
    apiGet.mockResolvedValueOnce({ data: { data: [row] } });

    const { result } = renderHook(() => useGetTransitionalDataLakes(), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual([row]));
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/transitional');
  });

  it('posts the resolved action on the existing lifecycle endpoint', async () => {
    const { wrapper } = mountWith();
    apiPost.mockResolvedValueOnce({ data: { success: true } });

    const { result } = renderHook(() => useRetryLakeLifecycle(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: 'lake1', action: 'unarchive' });
    });

    // The same call that stranded the lake - not a repair endpoint.
    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/lifecycle', { action: 'unarchive' });
  });

  it('refreshes the needs-attention list after a retry settles, so the row leaves it', async () => {
    const { wrapper, invalidate } = mountWith();
    apiPost.mockResolvedValueOnce({ data: { success: true } });

    const { result } = renderHook(() => useRetryLakeLifecycle(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ id: 'lake1', action: 'archive' });
    });

    const keys = invalidatedKeys(invalidate);
    expect(keys).toContain(JSON.stringify(['data-lakes', 'transitional']));
    // And the same surfaces a fixed-action lifecycle hook refreshes: the retry SETTLES the lake,
    // so the archived/deleted catalogs and the tag tree move with it.
    expect(keys).toContain(JSON.stringify(['data-lakes', 'archived']));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'deleted']));
    expect(keys).toContain(JSON.stringify(['dataLakeTagCounts']));
    expect(keys).toContain(JSON.stringify(['dataLakeConfigHistory', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeHealth', 'lake1']));
  });

  it('publishing a draft refreshes that lake\'s health, so the serving chip leaves "Draft, not used in answers"', async () => {
    // Serving is derived from lake.status server-side and the health query does not refetch on
    // focus, so this invalidation is the only thing that moves the chip without a reload.
    const { wrapper, invalidate } = mountWith();
    apiPost.mockResolvedValueOnce({ data: { success: true } });

    const { result } = renderHook(() => usePromoteDataLake(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('lake1');
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/lifecycle', { action: 'promote' });
    expect(invalidatedKeys(invalidate)).toContain(JSON.stringify(['dataLakeHealth', 'lake1']));
  });

  it('a fixed-action lifecycle hook refreshes the needs-attention list too', async () => {
    // Archiving a lake is what PUTS it in 'archiving'; if this list did not refresh, a lake that
    // then stranded would only appear after an unrelated refetch.
    const { wrapper, invalidate } = mountWith();
    apiPost.mockResolvedValueOnce({ data: { success: true } });

    const { result } = renderHook(() => useArchiveDataLake(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('lake1');
    });

    expect(invalidatedKeys(invalidate)).toContain(JSON.stringify(['data-lakes', 'transitional']));
  });
});

/**
 * Every data-lake mutation that refuses for a reason the user can act on must show that reason.
 *
 * The bug (#2466): these handlers toasted `error.message`, which on an axios rejection is the
 * generic "Request failed with status code 400" - the server's sentence sits at
 * `response.data.error` and was thrown away. So "Tag prefix X overlaps an existing data lake -
 * choose a different prefix" and "try again" both reached the user as the same status line.
 *
 * Driven through the real hooks rather than by unit-testing `serverRefusalMessage` directly: the
 * helper was already correct and already present in this file: the defect was in which handlers
 * called it, which only a test that mounts the hook can observe.
 */
/**
 * The SUCCESS paths of the two sharing doors. The refusal table below covers their error arm only,
 * which left the whole of the rest untested: invert the revoke toast's ternary, or drop either
 * hook's `configHistoryOf` invalidation so the History tab in the same modal serves stale rows,
 * and the suite stays green.
 *
 * Keys are asserted as literal prefixes rather than through `dataLakeKeys`, for the reason spelled
 * out above `lakeMemoryPollInterval`: building the expectation from the helper the hook calls would
 * still pass if that helper drifted away from what the query is keyed under.
 */
describe('the sharing doors on success', () => {
  const mountWith = <T>(hook: () => T) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return { invalidate, ...renderHook(hook, { wrapper }) };
  };

  beforeEach(() => {
    (toast.success as ReturnType<typeof vi.fn>).mockReset();
    apiPost.mockReset();
    apiDelete.mockReset();
  });

  it('grant refreshes the access view, the history and the lake LIST', async () => {
    apiPost.mockResolvedValueOnce({ data: { data: { principalId: 'u2', role: 'reader' } } });
    const { result, invalidate } = mountWith(() => useGrantLakeAccess());

    await act(async () => {
      await result.current.mutateAsync({
        id: 'lake1',
        principalType: 'user',
        principalEmail: 'a@b.co',
        role: 'reader',
      });
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/grants', {
      principalType: 'user',
      principalEmail: 'a@b.co',
      role: 'reader',
    });
    const keys = invalidate.mock.calls.map(c => JSON.stringify(c[0]?.queryKey));
    // The list goes too because the actor can target THEMSELVES: re-roling their own grant down
    // drops their manage rung while a cached `canManage` still lights Settings and Access.
    expect(keys).toContain(JSON.stringify(['data-lakes', 'access', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeConfigHistory', 'lake1']));
    expect(keys).toContain(JSON.stringify(['data-lakes']));
    expect(toast.success).toHaveBeenCalledWith('Access granted');
  });

  it('revoke sends the principal pair as QUERY params, and refreshes the same three', async () => {
    apiDelete.mockResolvedValueOnce({ data: { data: { revoked: true } } });
    const { result, invalidate } = mountWith(() => useRevokeLakeAccess());

    await act(async () => {
      await result.current.mutateAsync({ id: 'lake1', principalType: 'user', principalId: 'u2' });
    });

    // The pair is an identifier and DELETE bodies are unevenly supported by intermediaries, so the
    // door reads them off the query string - the route parses nothing else.
    expect(apiDelete).toHaveBeenCalledWith('/api/data-lakes/lake1/grants', {
      params: { principalType: 'user', principalId: 'u2' },
    });
    const keys = invalidate.mock.calls.map(c => JSON.stringify(c[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['data-lakes', 'access', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeConfigHistory', 'lake1']));
    expect(keys).toContain(JSON.stringify(['data-lakes']));
    expect(toast.success).toHaveBeenCalledWith('Access revoked');
  });

  // `revoked: false` is the outcome the caller asked for, so not an error - but saying "revoked"
  // would claim this call did something it did not. The honest copy is the whole point of the flag,
  // and it names the race, because the caller's own double-click can no longer reach this arm.
  it('revoke says the grant was already gone rather than claiming it removed one', async () => {
    apiDelete.mockResolvedValueOnce({ data: { data: { revoked: false } } });
    const { result } = mountWith(() => useRevokeLakeAccess());

    await act(async () => {
      await result.current.mutateAsync({ id: 'lake1', principalType: 'user', principalId: 'u2' });
    });

    expect(toast.success).toHaveBeenCalledWith(
      'That principal already had no access - someone else may have revoked it'
    );
  });
});

describe('server refusal text reaches the toast', () => {
  const mountHook = <T>(hook: () => T): { result: { current: T } } => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(hook, { wrapper });
  };

  // One entry per door, each with the kind of refusal that door actually sends. `invoke` carries
  // the hook's own mutate signature - they differ (an id, an object, a tag array, nothing).
  // `verb` names the axios method the door uses, because the mock to reject is not the same one.
  const doors: {
    name: string;
    refusal: string;
    status?: number;
    verb?: 'post' | 'delete';
    mount: () => { result: { current: { mutateAsync: (arg: never) => Promise<unknown> } } };
    arg: unknown;
  }[] = [
    {
      name: 'useApplyTaxonomySuggestions',
      refusal: "Could not verify this lake's tag prefix does not overlap another lake right now - try again",
      mount: () => mountHook(() => useApplyTaxonomySuggestions('b1')) as never,
      arg: [],
    },
    {
      name: 'useCreateDataLake',
      refusal: 'Tag prefix "acme:" overlaps an existing data lake - choose a different prefix.',
      mount: () => mountHook(() => useCreateDataLake()) as never,
      arg: { name: 'Acme', fileTagPrefix: 'acme:' },
    },
    {
      name: 'useSetLakeVisibility',
      refusal: 'Only the lake\u2019s owner can change how it is shared.',
      mount: () => mountHook(() => useSetLakeVisibility()) as never,
      arg: { id: 'lake1', visibility: 'public' },
    },
    {
      name: 'useArchiveDataLake',
      refusal: "Cannot archive a data lake in 'deleting' status",
      mount: () => mountHook(() => useArchiveDataLake()) as never,
      arg: 'lake1',
    },
    {
      name: 'useCleanupDataLake',
      refusal: 'Data lake must be soft-deleted before cleanup',
      mount: () => mountHook(() => useCleanupDataLake()) as never,
      arg: 'lake1',
    },
    {
      name: 'useRetryLakeLifecycle',
      refusal: 'This data lake is already being permanently deleted',
      mount: () => mountHook(() => useRetryLakeLifecycle()) as never,
      arg: { id: 'lake1', action: 'delete' },
    },
    {
      name: 'useReanalyzeTaxonomy',
      refusal: 'This batch is not in a state that can be re-analyzed right now',
      mount: () => mountHook(() => useReanalyzeTaxonomy('b1')) as never,
      arg: undefined,
    },
    {
      name: 'useDismissTaxonomy',
      refusal: 'Tag suggestions are not in a dismissible state for this batch',
      mount: () => mountHook(() => useDismissTaxonomy('b1')) as never,
      arg: undefined,
    },
    {
      name: 'useRechunkDataLake',
      refusal: 'This data lake is built into the platform and is read-only',
      mount: () => mountHook(() => useRechunkDataLake('lake1')) as never,
      arg: undefined,
    },
    {
      // Every refusal on the sharing door is the actionable kind, and "no account was found" is the
      // one a manager most needs: the alternative reading of a 400 here is that they mistyped.
      name: 'useGrantLakeAccess',
      refusal: 'No account was found for that email address',
      mount: () => mountHook(() => useGrantLakeAccess()) as never,
      arg: { id: 'lake1', principalType: 'user', principalEmail: 'a@b.co', role: 'reader' },
    },
    {
      name: 'useRevokeLakeAccess',
      refusal: 'This is an ownership grant; use transfer ownership to change it',
      verb: 'delete',
      mount: () => mountHook(() => useRevokeLakeAccess()) as never,
      arg: { id: 'lake1', principalType: 'user', principalId: 'u2' },
    },
  ];

  it.each(doors)('$name toasts the server sentence, not the status line', async ({ refusal, verb, mount, arg }) => {
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
    apiPost.mockReset();
    apiDelete.mockReset();
    (verb === 'delete' ? apiDelete : apiPost).mockRejectedValueOnce(axiosRefusal(400, refusal));

    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync(arg as never).catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith(refusal);
  });

  // The anti-cheat for the table above: `serverRefusalMessage` returns undefined when the body
  // carries no `error` key, and the handler must then fall back rather than toast "undefined".
  it('falls back to the generic copy when the server sent no reason', async () => {
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
    apiPost.mockReset();
    apiPost.mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 500'), {
        isAxiosError: true,
        response: { status: 500, data: {} },
      })
    );

    const { result } = mountHook(() => useApplyTaxonomySuggestions('b1'));
    await act(async () => {
      await result.current.mutateAsync([]).catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith('Request failed with status code 500');
  });

  // A non-axios throw (a bug in the mutationFn itself) must not be swallowed into the fallback -
  // its own message is the only diagnostic there is.
  it('keeps a non-axios error message', async () => {
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
    apiPost.mockReset();
    apiPost.mockRejectedValueOnce(new Error('boom'));

    const { result } = mountHook(() => useApplyTaxonomySuggestions('b1'));
    await act(async () => {
      await result.current.mutateAsync([]).catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith('boom');
  });
});

/**
 * The client half of #3167. The server authorizes a non-owning lake manager only on the lake it is
 * NAMED, so a dropped `dataLakeId` here does not error - the request simply falls back to the
 * caller's own rights and 404s again, which is exactly the bug. Asserting the body is the only
 * place that regression is visible.
 */
describe('useReprocessFabFile request body', () => {
  const mount = <T>(hook: () => T): { result: { current: T } } => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(hook, { wrapper });
  };

  beforeEach(() => {
    apiPost.mockReset();
    apiPost.mockResolvedValue({ data: { messageId: 'm1' } });
  });

  it('names the lake whose manage rights authorize a file the caller does not own', async () => {
    const { result } = mount(() => useReprocessFabFile('lake1'));
    await act(async () => {
      await result.current.mutateAsync('file1');
    });

    expect(apiPost).toHaveBeenCalledWith('/api/files/reprocess', { fabFileId: 'file1', dataLakeId: 'lake1' });
  });

  it('omits dataLakeId entirely when there is no lake context, rather than sending null', async () => {
    const { result } = mount(() => useReprocessFabFile(null));
    await act(async () => {
      await result.current.mutateAsync('file1');
    });

    expect(apiPost).toHaveBeenCalledWith('/api/files/reprocess', { fabFileId: 'file1' });
  });
});

describe('useScanDataLakeFindings', () => {
  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useScanDataLakeFindings('lake1'), { wrapper });
    return { result, invalidate };
  };

  beforeEach(() => {
    apiPost.mockReset();
    (toast.success as ReturnType<typeof vi.fn>).mockReset();
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
  });

  it('runs detection on the lake and re-reads every findings filter plus the health badge', async () => {
    apiPost.mockResolvedValueOnce({
      data: { countsByKind: { 'metric-disagreement': 2, 'date-disagreement': 1 }, memberCount: 4 },
    });
    const { result, invalidate } = mount();
    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/inconsistencies');
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    // The bare prefix, so the dialog's filtered list and the chip's open-only count both refresh.
    expect(keys).toContain(JSON.stringify(['dataLakeFindings', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeHealth', 'lake1']));
    expect(toast.success).toHaveBeenCalledWith('Scanned 4 document(s), found 3 finding(s).');
  });

  it('says nothing was read rather than calling an empty lake clean', async () => {
    apiPost.mockResolvedValueOnce({ data: { countsByKind: {}, memberCount: 0 } });
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(toast.success).toHaveBeenCalledWith(
      expect.stringMatching(/^Scanned 0 documents\..*no document in this lake has text/i)
    );
  });

  it("surfaces the rate limit's own retry hint, not axios' status line", async () => {
    apiPost.mockRejectedValueOnce(axiosRefusal(429, 'Rate limit exceeded. Try again in 120 seconds.'));
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync().catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith('Rate limit exceeded. Try again in 120 seconds.');
  });
});

describe('useRuleOnDataLakeFinding', () => {
  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useRuleOnDataLakeFinding('lake1'), { wrapper });
    return { result, invalidate };
  };

  const invalidatedKeys = (invalidate: { mock: { calls: unknown[][] } }) =>
    invalidate.mock.calls.map(call => JSON.stringify((call[0] as { queryKey?: unknown })?.queryKey));

  beforeEach(() => {
    apiPost.mockReset();
    (toast.success as ReturnType<typeof vi.fn>).mockReset();
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
    (toast.warning as ReturnType<typeof vi.fn>).mockReset();
  });

  it('posts a resolve with its note and re-reads every findings filter', async () => {
    apiPost.mockResolvedValueOnce({ data: { data: { id: 'f1' }, beliefRecorded: true } });
    const { result, invalidate } = mount();
    await act(async () => {
      await result.current.mutateAsync({ findingId: 'f1', action: 'resolve', resolution: 'fixed the number' });
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/findings/f1', {
      action: 'resolve',
      resolution: 'fixed the number',
    });
    // The bare prefix, so a resolved row leaves an "Open" list and appears under "Resolved".
    expect(invalidatedKeys(invalidate)).toContain(JSON.stringify(['dataLakeFindings', 'lake1']));
    expect(toast.success).toHaveBeenCalledWith('Finding resolved');
  });

  it('posts a null assignee to unassign', async () => {
    apiPost.mockResolvedValueOnce({ data: { data: { id: 'f1' } } });
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ findingId: 'f1', action: 'assign', assigneeUserId: null });
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/findings/f1', {
      action: 'assign',
      assigneeUserId: null,
    });
    expect(toast.success).toHaveBeenCalledWith('Assignment updated');
  });

  it('tells a curator when their note did not reach lake memory', async () => {
    apiPost.mockResolvedValueOnce({
      data: { data: { id: 'f1' }, beliefRecorded: false, beliefSkipReason: 'lake-disabled' },
    });
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ findingId: 'f1', action: 'dismiss', resolution: 'not a real conflict' });
    });

    // The exact copy, not /not remembered/: five of the six skip reasons share that tail, so a loose
    // matcher cannot tell the reason the server gave from any other.
    expect(toast.warning).toHaveBeenCalledWith('Lake memory is off for this lake, so the note was not remembered.');
  });

  it('warns generically when a sent note was dropped with no reason', async () => {
    apiPost.mockResolvedValueOnce({ data: { data: { id: 'f1' }, beliefRecorded: false } });
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ findingId: 'f1', action: 'resolve', resolution: 'reconciled' });
    });

    // The belief writer's catch path returns no reason; the note was still dropped, so the curator
    // must not be left with only the success toast.
    expect(toast.warning).toHaveBeenCalledWith('The ruling was recorded, but the note was not saved to lake memory.');
  });

  it('stays silent about memory when no note was sent', async () => {
    apiPost.mockResolvedValueOnce({
      data: { data: { id: 'f1' }, beliefRecorded: false, beliefSkipReason: 'no-resolution' },
    });
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ findingId: 'f1', action: 'dismiss' });
    });

    expect(toast.success).toHaveBeenCalledWith('Finding dismissed');
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('stays silent about memory on an assignment', async () => {
    apiPost.mockResolvedValueOnce({ data: { data: { id: 'f1' }, beliefRecorded: false } });
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ findingId: 'f1', action: 'assign', assigneeUserId: 'u2' });
    });

    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("surfaces the route's double-resolve refusal and refreshes the stale row", async () => {
    apiPost.mockRejectedValueOnce(axiosRefusal(400, 'This finding has already been ruled on'));
    const { result, invalidate } = mount();
    await act(async () => {
      await result.current.mutateAsync({ findingId: 'f1', action: 'resolve' }).catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith('This finding has already been ruled on');
    // The refusal means the cached `open` row is stale; the invalidate is what refreshes it.
    expect(invalidatedKeys(invalidate)).toContain(JSON.stringify(['dataLakeFindings', 'lake1']));
  });

  it('falls back to its own sentence when the refusal carries no server text', async () => {
    apiPost.mockRejectedValueOnce(new Error('Network Error'));
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ findingId: 'f1', action: 'resolve' }).catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith('Could not record that ruling. Try again shortly.');
  });

  it('stays pending until the findings refetch lands, so a second click cannot slip through', async () => {
    apiPost.mockResolvedValueOnce({ data: { data: { id: 'f1' }, beliefRecorded: true } });
    let releaseRefetch!: () => void;
    const refetch = new Promise<void>(resolve => {
      releaseRefetch = resolve;
    });
    const { result, invalidate } = mount();
    // Hold the invalidation open, standing in for a slow list refetch after the POST has returned.
    invalidate.mockReturnValueOnce(refetch);

    act(() => {
      result.current.mutate({ findingId: 'f1', action: 'resolve' });
    });
    // Let the POST resolve and its onSuccess run while the refetch is still held open. Without the
    // returned invalidation the mutation has already settled here, with the stale `open` row still
    // cached and the buttons live again.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(result.current.isPending).toBe(true);

    await act(async () => {
      releaseRefetch();
      await refetch;
    });
    await waitFor(() => expect(result.current.isPending).toBe(false));
  });
});

describe('useLakeFileTags', () => {
  it('reads one file current prefixed tags from the lake-scoped route', async () => {
    apiGet.mockReset();
    apiGet.mockResolvedValueOnce({ data: { prefix: 'lk:', current: ['lk:finance'] } });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);

    const { result } = renderHook(() => useLakeFileTags('lake1', 'f1'), { wrapper });

    await waitFor(() => expect(result.current.data).toEqual({ prefix: 'lk:', current: ['lk:finance'] }));
    expect(apiGet).toHaveBeenCalledWith('/api/data-lakes/lake1/files/f1/tags');
  });
});

describe('useApplyCorpusAction', () => {
  const mount = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = renderHook(() => useApplyCorpusAction(), { wrapper });
    return { result, invalidate };
  };

  beforeEach(() => {
    apiPost.mockReset();
    (toast.success as ReturnType<typeof vi.fn>).mockReset();
    (toast.error as ReturnType<typeof vi.fn>).mockReset();
  });

  it('posts the action to the finding door and re-reads findings, membership and the tag seed', async () => {
    apiPost.mockResolvedValueOnce({
      data: {
        data: {
          action: 'merge',
          findingId: 'finding-1',
          targets: [
            { fabFileId: 'a', fileName: 'a.md', role: 'kept' },
            { fabFileId: 'b', fileName: 'b.md', role: 'retired' },
          ],
          detail: { removedFabFileIds: ['b'] },
        },
      },
    });
    const { result, invalidate } = mount();

    await act(async () => {
      await result.current.mutateAsync({
        dataLakeId: 'lake1',
        findingId: 'finding-1',
        body: { action: 'merge', keepFabFileId: 'a', retireFabFileIds: ['b'] },
      });
    });

    expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/findings/finding-1/corpus-action', {
      action: 'merge',
      keepFabFileId: 'a',
      retireFabFileIds: ['b'],
    });
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['dataLakeFindings', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeFiles', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeFileTags', 'lake1']));
    expect(toast.success).toHaveBeenCalledWith(
      'Removed 1 document from this lake.',
      expect.objectContaining({ duration: expect.any(Number) })
    );
  });

  it('offers Undo on a merge that restores every removed document through the membership door', async () => {
    apiPost.mockResolvedValueOnce({
      data: {
        data: {
          action: 'merge',
          findingId: 'finding-1',
          targets: [
            { fabFileId: 'a', fileName: 'a.md', role: 'kept' },
            { fabFileId: 'b', fileName: 'b.md', role: 'retired' },
            { fabFileId: 'c', fileName: 'c.md', role: 'retired' },
          ],
          detail: { removedFabFileIds: ['b', 'c'] },
        },
      },
    });
    // The restores land on the same mocked POST.
    apiPost.mockResolvedValue({ data: { success: true, fileCount: 1, totalSizeBytes: 1 } });
    const { result, invalidate } = mount();

    await act(async () => {
      await result.current.mutateAsync({
        dataLakeId: 'lake1',
        findingId: 'finding-1',
        body: { action: 'merge', keepFabFileId: 'a', retireFabFileIds: ['b', 'c'] },
      });
    });

    const [, options] = (toast.success as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      { action: { onClick: () => void } },
    ];
    // Scope the assertion to the Undo itself: the forward action already refreshed these keys.
    invalidate.mockClear();
    act(() => options.action.onClick());

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/files/b');
      expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/files/c');
    });

    // A merge Undo is a membership change like any other, so it must stale the findings queue and
    // the retag seed too - not just the lake's file list.
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['dataLakeFindings', 'lake1']));
    expect(keys).toContain(JSON.stringify(['dataLakeFileTags', 'lake1']));
  });

  it('undoes a supersede by posting unsupersede back to the same door', async () => {
    apiPost.mockResolvedValueOnce({
      data: {
        data: {
          action: 'supersede',
          findingId: 'finding-1',
          targets: [
            { fabFileId: 'a', fileName: 'a.md', role: 'kept' },
            { fabFileId: 'b', fileName: 'b.md', role: 'retired' },
          ],
          detail: { suppressedFromRanking: 'b', removedFromCorpus: false },
        },
      },
    });
    apiPost.mockResolvedValue({
      data: { data: { action: 'unsupersede', findingId: 'finding-1', targets: [], detail: {} } },
    });
    const { result, invalidate } = mount();

    await act(async () => {
      await result.current.mutateAsync({
        dataLakeId: 'lake1',
        findingId: 'finding-1',
        body: { action: 'supersede', keepFabFileId: 'a', retireFabFileId: 'b' },
      });
    });

    const [, options] = (toast.success as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      { action: { onClick: () => void } },
    ];
    // Scope the assertion to the Undo itself: the forward action already refreshed these keys.
    invalidate.mockClear();
    act(() => options.action.onClick());

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith('/api/data-lakes/lake1/findings/finding-1/corpus-action', {
        action: 'unsupersede',
        fabFileId: 'b',
      });
      const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
      expect(keys).toContain(JSON.stringify(['dataLakeFindings', 'lake1']));
      expect(keys).toContain(JSON.stringify(['dataLakeFileTags', 'lake1']));
    });
  });

  it('toasts the returned-to-ranking name when a mutation un-supersedes a file', async () => {
    apiPost.mockResolvedValueOnce({
      data: {
        data: {
          action: 'unsupersede',
          findingId: 'finding-1',
          targets: [{ fabFileId: 'b', fileName: 'b.md', role: 'restored' }],
          detail: { returnedToRanking: 'b' },
        },
      },
    });
    const { result, invalidate } = mount();

    await act(async () => {
      await result.current.mutateAsync({
        dataLakeId: 'lake1',
        findingId: 'finding-1',
        body: { action: 'unsupersede', fabFileId: 'b' },
      });
    });

    expect(toast.success).toHaveBeenCalledWith('"b.md" returned to ranking.');
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['dataLakeFindings', 'lake1']));
  });

  it('stays pending until the findings refetch lands, so a second click cannot act on stale rows', async () => {
    apiPost.mockResolvedValueOnce({
      data: {
        data: {
          action: 'unsupersede',
          findingId: 'finding-1',
          targets: [{ fabFileId: 'b', fileName: 'b.md', role: 'restored' }],
          detail: {},
        },
      },
    });
    let release!: () => void;
    const refetch = new Promise<void>(resolve => {
      release = resolve;
    });
    const { result, invalidate } = mount();
    invalidate.mockImplementation(filters =>
      JSON.stringify(filters?.queryKey) === JSON.stringify(['dataLakeFindings', 'lake1']) ? refetch : Promise.resolve()
    );

    act(() => {
      result.current.mutate({
        dataLakeId: 'lake1',
        findingId: 'finding-1',
        body: { action: 'unsupersede', fabFileId: 'b' },
      });
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(result.current.isPending).toBe(true);

    await act(async () => {
      release();
    });
    await waitFor(() => expect(result.current.isPending).toBe(false));
  });

  it('re-reads the findings list when the server refuses, since the refusal can mean the rows are stale', async () => {
    apiPost.mockRejectedValueOnce(axiosRefusal(400, 'This document is not superseded in this data lake'));
    const { result, invalidate } = mount();

    await act(async () => {
      await result.current
        .mutateAsync({
          dataLakeId: 'lake1',
          findingId: 'finding-1',
          body: { action: 'unsupersede', fabFileId: 'b' },
        })
        .catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith('This document is not superseded in this data lake');
    const keys = invalidate.mock.calls.map(call => JSON.stringify(call[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['dataLakeFindings', 'lake1']));
  });

  it('surfaces the server refusal text on a closed finding rather than axios status line', async () => {
    apiPost.mockRejectedValueOnce(axiosRefusal(400, 'This finding has already been ruled on'));
    const { result } = mount();

    await act(async () => {
      await result.current
        .mutateAsync({
          dataLakeId: 'lake1',
          findingId: 'finding-1',
          body: { action: 'retag', fabFileId: 'a', tags: [] },
        })
        .catch(() => {});
    });

    expect(toast.error).toHaveBeenCalledWith('This finding has already been ruled on');
  });
});

describe('useUpdateDataLake success toast', () => {
  const mount = (opts?: { notifySuccess?: boolean }) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(() => useUpdateDataLake(opts), { wrapper });
  };

  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
  });

  it('toasts success by default', async () => {
    apiPut.mockResolvedValueOnce({ data: { id: 'lake1' } });
    const { result } = mount();
    await act(async () => {
      await result.current.mutateAsync({ id: 'lake1', name: 'Renamed' });
    });
    expect(toast.success).toHaveBeenCalledWith('Data lake updated');
  });

  it('stays silent when notifySuccess is false', async () => {
    apiPut.mockResolvedValueOnce({ data: { id: 'lake1' } });
    const { result } = mount({ notifySuccess: false });
    await act(async () => {
      await result.current.mutateAsync({ id: 'lake1', name: 'Renamed' });
    });
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('researchAssistErrorText', () => {
  it('shows the server message on a refusal', () => {
    expect(researchAssistErrorText(axiosRefusal(402, 'Out of credits.'))).toBe('Out of credits.');
    expect(researchAssistErrorText(axiosRefusal(403, 'Not allowed.'))).toBe('Not allowed.');
  });

  it('keeps the rate limit text on a 429', () => {
    expect(researchAssistErrorText(axiosRefusal(429, 'slow down'))).toBe('Too many requests. Try again in a while.');
  });

  it('falls back to the generic text for a non-axios error', () => {
    expect(researchAssistErrorText(new Error('boom'))).toBe('Could not get a suggestion. Try again.');
  });
});
