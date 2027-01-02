import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { IFabFileDocument, ISessionDocument } from '@bike4mind/common';

// changeSession reads the user reactively via `useUser(s => s.currentUser?.id)` and
// `...?.lastNotebookId`, so the write only fires when this mock carries a lastNotebookId that
// differs from the session being opened.
const mocks = vi.hoisted(() => ({
  currentUser: { id: 'u1', lastNotebookId: 'session-old' } as { id: string; lastNotebookId: string | null },
  updateUserToServer: vi.fn(),
}));

vi.mock('@client/app/utils/userAPICalls', () => ({ updateUserToServer: mocks.updateUserToServer }));

vi.mock('@client/app/contexts/UserContext', () => {
  const useUser = (selector?: (s: { currentUser: typeof mocks.currentUser }) => unknown): unknown => {
    const state = { currentUser: mocks.currentUser };
    return selector ? selector(state) : state;
  };
  return { useUser: Object.assign(useUser, { getState: () => ({ currentUser: mocks.currentUser }) }) };
});

vi.mock('@client/app/utils/sessionsAPICalls', () => ({
  pushChatMessage: vi.fn().mockResolvedValue({}),
  updateSessionToServer: vi.fn().mockResolvedValue({}),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { post: vi.fn().mockResolvedValue({ data: {} }), get: vi.fn().mockResolvedValue({ data: {} }) },
}));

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

vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: { experimentalFeatures: {} } }),
}));

vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: () => false, isLoading: false }),
}));

import { SessionsProvider, useSessions } from './SessionsContext';
import useSessionLayout from '@client/app/hooks/useSessionLayout';

const NEW_SESSION_ID = 'session-new';

/**
 * getOrFetchSession resolves through `ensureQueryData`, so seeding the cache is enough to
 * open a session without a network mock (staleTime is 30 minutes, so the entry stays fresh).
 */
function renderSessions() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['sessions', NEW_SESSION_ID], { id: NEW_SESSION_ID } as unknown as ISessionDocument);
  const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

  const rendered = renderHook(() => useSessions(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <SessionsProvider>{children}</SessionsProvider>
      </QueryClientProvider>
    ),
  });

  return { ...rendered, invalidateSpy };
}

describe('SessionsContext - lastNotebookId write on session switch', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  /**
   * Only the calls this fix is responsible for. Counting every console.error would make the
   * test hostage to unrelated logging from anything else the provider renders.
   */
  const lastNotebookErrors = () =>
    errorSpy.mock.calls.filter(([message]) => 'string' === typeof message && message.includes('lastNotebookId'));

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUser = { id: 'u1', lastNotebookId: 'session-old' };
    mocks.updateUserToServer.mockResolvedValue({});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('persists the newly opened session as lastNotebookId', async () => {
    const { result, invalidateSpy } = renderSessions();

    await act(async () => {
      await result.current.changeSession(NEW_SESSION_ID);
    });

    expect(mocks.updateUserToServer).toHaveBeenCalledWith('u1', { lastNotebookId: NEW_SESSION_ID });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sessions', NEW_SESSION_ID] });
    expect(result.current.currentSessionId).toBe(NEW_SESSION_ID);
    // A handler that logged unconditionally would satisfy the failure test below.
    expect(lastNotebookErrors()).toHaveLength(0);
  });

  it('skips the write when the user is already on that notebook, but still refreshes the session', async () => {
    mocks.currentUser = { id: 'u1', lastNotebookId: NEW_SESSION_ID };
    const { result, invalidateSpy } = renderSessions();

    await act(async () => {
      await result.current.changeSession(NEW_SESSION_ID);
    });

    expect(mocks.updateUserToServer).not.toHaveBeenCalled();
    // #1632 finding 3: the ['sessions', id] invalidation must not be gated on the user-record
    // comparison. If it were still inside the write guard, opening your stored last notebook
    // would skip the refresh and serve up-to-30-min-stale data.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sessions', NEW_SESSION_ID] });
    expect(result.current.currentSessionId).toBe(NEW_SESSION_ID);
  });

  // The bug (#1552): the write was fire-and-forget with no rejection handler at all, so a
  // non-2xx escaped as an unhandled rejection. Asserting the log is what pins that - an
  // escaped rejection alone does not fail a vitest run (the process exits before node emits
  // `unhandledRejection`), so a test that only awaited changeSession would pass either way.
  it('handles a rejected write instead of leaking an unhandled rejection', async () => {
    const failure = new Error('boom');
    mocks.updateUserToServer.mockRejectedValue(failure);
    const { result } = renderSessions();

    await act(async () => {
      // Resolving matters: the write is deliberately not awaited, so awaiting it (without a
      // catch) would surface the failure as a rejected changeSession and break the switch.
      await expect(result.current.changeSession(NEW_SESSION_ID)).resolves.toBeUndefined();
    });

    expect(lastNotebookErrors()).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('lastNotebookId'), failure);
  });

  it('still switches session when the write fails', async () => {
    mocks.updateUserToServer.mockRejectedValue(new Error('boom'));
    const { result } = renderSessions();

    await act(async () => {
      await result.current.changeSession(NEW_SESSION_ID);
    });

    expect(result.current.currentSessionId).toBe(NEW_SESSION_ID);
    expect(result.current.currentSession?.id).toBe(NEW_SESSION_ID);
  });
});

describe('SessionsContext - restored-layout marker when a session cannot be opened', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUser = { id: 'u1', lastNotebookId: 'session-old' };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useSessionLayout.setState({ layoutRestoredOnLoad: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useSessionLayout.setState({ layoutRestoredOnLoad: false });
  });

  it('ends the marker when the open fails, so a restored pane does not keep spinning', async () => {
    const { result } = renderSessions();
    vi.spyOn(QueryClient.prototype, 'ensureQueryData').mockRejectedValue(new Error('404'));

    await act(async () => {
      await result.current.changeSession('session-missing');
    });

    expect(result.current.currentSessionId).toBeNull();
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false);
  });

  it('keeps the marker when the open succeeds', async () => {
    const { result } = renderSessions();

    await act(async () => {
      await result.current.changeSession(NEW_SESSION_ID);
    });

    expect(result.current.currentSessionId).toBe(NEW_SESSION_ID);
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);
  });
});

describe('SessionsContext - file preview on session switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateUserToServer.mockResolvedValue({});
  });

  afterEach(() => {
    useSessionLayout.setState({ previewFile: null, citedPassage: null });
  });

  // No viewer is mounted here, as when it is closed or the chat is docked.
  it('drops the preview and cited passage of the notebook being left', async () => {
    useSessionLayout.setState({
      previewFile: { id: 'file-1' } as IFabFileDocument,
      citedPassage: { fileId: 'file-1', chunkId: 'chunk-1', passage: 'text' },
    });
    const { result } = renderSessions();

    await act(async () => {
      await result.current.changeSession(NEW_SESSION_ID);
    });

    expect(useSessionLayout.getState().previewFile).toBeNull();
    expect(useSessionLayout.getState().citedPassage).toBeNull();
  });

  // A new chat gets its saved id this way while its viewer is open.
  it('keeps the preview when only the session id is replaced', () => {
    const previewFile = { id: 'file-1' } as IFabFileDocument;
    useSessionLayout.setState({ previewFile });
    const { result } = renderSessions();

    act(() => result.current.setCurrentSessionId(NEW_SESSION_ID));

    expect(useSessionLayout.getState().previewFile).toBe(previewFile);
  });
});
