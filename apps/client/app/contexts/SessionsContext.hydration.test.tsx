import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { IFabFileDocument, ISessionDocument } from '@bike4mind/common';

const mockGetFabFilesByIds = vi.fn();

vi.mock('@client/app/utils/filesAPICalls', () => ({
  getFabFilesFromServerByIds: (ids: string[]) => mockGetFabFilesByIds(ids),
}));

vi.mock('@client/app/utils/sessionsAPICalls', () => ({
  pushChatMessage: vi.fn().mockResolvedValue({}),
  updateSessionToServer: vi.fn().mockResolvedValue({}),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { post: vi.fn().mockResolvedValue({ data: {} }), get: vi.fn().mockResolvedValue({ data: {} }) },
}));

vi.mock('@client/app/contexts/UserContext', () => {
  const mockGetState = () => ({ currentUser: { id: 'u1' } });
  const useUser = Object.assign(vi.fn().mockReturnValue(null), { getState: mockGetState });
  return { useUser };
});

vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: Object.assign(
    (selector?: (s: Record<string, unknown>) => unknown): unknown => {
      const state: Record<string, unknown> = {
        setLLM: vi.fn(),
        selectSessionModel: vi.fn(),
        tools: [],
      };
      return selector ? selector(state) : state;
    },
    { getState: () => ({ hasExplicitSessionModelSelection: false }) }
  ),
}));

vi.mock('@client/app/hooks/data/fabFiles', () => ({ useGetFabFiles: () => ({ data: null }) }));
vi.mock('@client/app/hooks/data/agents', () => ({ useGetAgents: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/data/settings', () => ({ useSettingsFromServer: () => ({ data: [] }) }));

vi.mock('@client/app/utils/react-query', () => ({
  updateAllQueryData: vi.fn(),
  useSubscribeCollection: vi.fn(),
}));

vi.mock('../utils/dexie', () => ({
  dexie: {
    fabFiles: {
      where: vi.fn().mockReturnThis(),
      anyOf: vi.fn().mockReturnThis(),
      toArray: vi.fn().mockResolvedValue([]),
    },
  },
}));

vi.mock('@client/app/utils/userAPICalls', () => ({ updateUserToServer: vi.fn().mockResolvedValue({}) }));

vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: { experimentalFeatures: {} } }),
}));

vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: () => false, isLoading: false }),
}));

import { SessionsProvider, useSessions, useWorkBenchStore } from './SessionsContext';
import useSessionLayout from '@client/app/hooks/useSessionLayout';

const SESSION_ID = 'session-1';

const fabFile = (id: string): IFabFileDocument =>
  ({ id, fileName: `${id}.pdf`, mimeType: 'application/pdf' }) as IFabFileDocument;

const sessionWith = (knowledgeIds: string[]): ISessionDocument =>
  ({ id: SESSION_ID, knowledgeIds }) as unknown as ISessionDocument;

function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <SessionsProvider>{children}</SessionsProvider>
      </QueryClientProvider>
    );
  };
}

const isHydrated = () => useWorkBenchStore.getState().isWorkBenchHydrated(SESSION_ID);

const workbenchIds = () => (useWorkBenchStore.getState().getWorkBenchFiles(SESSION_ID) ?? []).map(f => f.id);

async function hydrate(result: { current: ReturnType<typeof useSessions> }, knowledgeIds: string[]) {
  await act(async () => {
    result.current.setCurrentSessionId(SESSION_ID);
    result.current.setCurrentSession(sessionWith(knowledgeIds));
  });
}

describe('SessionsContext workbench hydration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkBenchStore.setState({ sessionStates: {} });
    useSessionLayout.setState({ layoutRestoredOnLoad: false });
  });

  it('hydrates the workbench in knowledgeIds order, not fetch-response order', async () => {
    // The server is free to return $in results in any order; knowledgeIds is the
    // ordering that must survive, because the next write rebuilds it from the workbench.
    mockGetFabFilesByIds.mockResolvedValue([fabFile('c'), fabFile('a'), fabFile('b')]);

    const { result } = renderHook(() => useSessions(), { wrapper: makeWrapper() });
    await hydrate(result, ['a', 'b', 'c']);

    await waitFor(() => expect(workbenchIds()).toEqual(['a', 'b', 'c']));
  });

  it('drops a knowledgeId the server cannot resolve rather than leaving a hole', async () => {
    mockGetFabFilesByIds.mockResolvedValue([fabFile('a')]);

    const { result } = renderHook(() => useSessions(), { wrapper: makeWrapper() });
    await hydrate(result, ['a', 'deleted-file']);

    await waitFor(() => expect(workbenchIds()).toEqual(['a']));
  });

  it('ignores a stale hydration that resolves after a newer one started', async () => {
    // The guard this locks: without a generation check the slow first fetch lands last
    // and overwrites the workbench with the OLDER knowledgeIds set. The next
    // knowledgeIds write is rebuilt from that bucket, so the dropped file is persisted
    // as gone - a lost update, not just a stale render.
    let releaseFirst: (v: IFabFileDocument[]) => void = () => {};
    const firstFetch = new Promise<IFabFileDocument[]>(resolve => {
      releaseFirst = resolve;
    });

    mockGetFabFilesByIds.mockReturnValueOnce(firstFetch).mockResolvedValueOnce([fabFile('a'), fabFile('b')]);

    const { result } = renderHook(() => useSessions(), { wrapper: makeWrapper() });

    await hydrate(result, ['a']);
    await hydrate(result, ['a', 'b']);
    await waitFor(() => expect(workbenchIds()).toEqual(['a', 'b']));

    await act(async () => {
      releaseFirst([fabFile('a')]);
      await firstFetch;
    });

    expect(workbenchIds()).toEqual(['a', 'b']);
  });

  it('marks the bucket hydrated only once the fetch lands', async () => {
    let release: (v: IFabFileDocument[]) => void = () => {};
    mockGetFabFilesByIds.mockReturnValue(
      new Promise<IFabFileDocument[]>(resolve => {
        release = resolve;
      })
    );

    const { result } = renderHook(() => useSessions(), { wrapper: makeWrapper() });
    await hydrate(result, ['a']);
    expect(isHydrated()).toBe(false);

    await act(async () => {
      release([fabFile('a')]);
    });
    expect(isHydrated()).toBe(true);
  });

  it('leaves the bucket unhydrated when the fetch fails', async () => {
    // An attach after a failed hydration would PUT a partial list over the real one, so
    // adds must stay refused rather than the window silently closing.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetFabFilesByIds.mockRejectedValue(new Error('offline'));

    const { result } = renderHook(() => useSessions(), { wrapper: makeWrapper() });
    await hydrate(result, ['a']);

    await waitFor(() => expect(consoleError).toHaveBeenCalled());
    expect(isHydrated()).toBe(false);
    consoleError.mockRestore();
  });

  it('ends the restored-layout marker when the fetch fails, so the pane stops showing its loading state', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetFabFilesByIds.mockRejectedValue(new Error('offline'));
    useSessionLayout.setState({ layoutRestoredOnLoad: true });

    const { result } = renderHook(() => useSessions(), { wrapper: makeWrapper() });
    await hydrate(result, ['a']);

    await waitFor(() => expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false));
    expect(isHydrated()).toBe(false);
    consoleError.mockRestore();
  });

  it('leaves the restored-layout marker alone when a superseded fetch fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let failFirst: (e: Error) => void = () => {};
    mockGetFabFilesByIds
      .mockReturnValueOnce(
        new Promise<IFabFileDocument[]>((_, reject) => {
          failFirst = reject;
        })
      )
      .mockReturnValueOnce(new Promise<IFabFileDocument[]>(() => {}));
    useSessionLayout.setState({ layoutRestoredOnLoad: true });

    const { result } = renderHook(() => useSessions(), { wrapper: makeWrapper() });
    await hydrate(result, ['a']);
    await hydrate(result, ['a', 'b']);

    await act(async () => {
      failFirst(new Error('offline'));
      await Promise.resolve();
    });

    expect(consoleError).toHaveBeenCalled();
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);
    consoleError.mockRestore();
  });

  it('marks a loaded notebook with no knowledge files hydrated without fetching', async () => {
    const { result } = renderHook(() => useSessions(), { wrapper: makeWrapper() });
    await hydrate(result, []);

    expect(isHydrated()).toBe(true);
    expect(mockGetFabFilesByIds).not.toHaveBeenCalled();
  });
});
