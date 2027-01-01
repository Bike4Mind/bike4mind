import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mockSetLLM = vi.fn();
const mockSelectSessionModel = vi.fn();
let mockTools: string[] = [];
const mockToast = vi.hoisted(() => ({ info: vi.fn(), success: vi.fn(), error: vi.fn() }));

vi.mock('sonner', () => ({ toast: mockToast }));

vi.mock('@client/app/utils/sessionsAPICalls', () => ({
  pushChatMessage: vi.fn().mockResolvedValue({}),
  updateSessionToServer: vi.fn().mockResolvedValue({}),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { post: vi.fn().mockResolvedValue({ data: {} }), get: vi.fn().mockResolvedValue({ data: {} }) },
}));

vi.mock('@client/app/contexts/UserContext', () => {
  const mockGetState = () => ({ currentUser: { id: 'u1' } });
  // changeSession bails out without a signed-in user id.
  const useUser = Object.assign(
    vi.fn((selector?: (s: { currentUser: { id: string } }) => unknown) =>
      selector ? selector({ currentUser: { id: 'u1' } }) : null
    ),
    { getState: mockGetState }
  );
  return { useUser };
});

vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: Object.assign(
    (selector?: (s: Record<string, unknown>) => unknown): unknown => {
      const state: Record<string, unknown> = {
        setLLM: mockSetLLM,
        selectSessionModel: mockSelectSessionModel,
        tools: mockTools,
      };
      return selector ? selector(state) : state;
    },
    { getState: () => ({ hasExplicitSessionModelSelection: false }) }
  ),
}));

vi.mock('@client/app/hooks/data/sessions', () => ({
  getOrFetchSession: vi.fn(async (_client: unknown, id: string) => ({ id, _id: id })),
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

import { SessionsProvider, useSessions } from './SessionsContext';
import { getOrFetchSession } from '@client/app/hooks/data/sessions';

const DEEP_RESEARCH_TOAST = 'Deep Research disabled when switching notebooks. Re-enable in tools if needed.';

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook(() => useSessions(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <SessionsProvider>{children}</SessionsProvider>
      </QueryClientProvider>
    ),
  });
}

describe('SessionsContext - deep research auto-disable on notebook switch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockSetLLM.mockReset();
    mockToast.info.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops deep_research from the tools and shows the toast when opening notebook B', async () => {
    mockTools = ['deep_research', 'web_search'];
    const { result } = setup();

    act(() => result.current.setCurrentSessionId('notebook-a'));
    expect(mockSetLLM).not.toHaveBeenCalled();

    await act(() => result.current.changeSession('notebook-b'));
    expect(mockSetLLM).toHaveBeenCalledTimes(1);
    expect(mockSetLLM).toHaveBeenCalledWith({ tools: ['web_search'] });

    // The toast is deferred, so nothing fires until the timer elapses.
    act(() => vi.advanceTimersByTime(999));
    expect(mockToast.info).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(mockToast.info).toHaveBeenCalledTimes(1);
    expect(mockToast.info).toHaveBeenCalledWith(DEEP_RESEARCH_TOAST);
  });

  it('drops deep_research and shows the toast when New Chat clears the saved notebook', () => {
    mockTools = ['deep_research', 'web_search'];
    const { result } = setup();

    act(() => result.current.setCurrentSessionId('notebook-a'));
    act(() => result.current.setCurrentSessionId(null));
    expect(mockSetLLM).toHaveBeenCalledExactlyOnceWith({ tools: ['web_search'] });

    act(() => vi.advanceTimersByTime(1000));
    expect(mockToast.info).toHaveBeenCalledExactlyOnceWith(DEEP_RESEARCH_TOAST);
  });

  it('keeps deep_research when a new chat swaps its optimistic id for the saved one', () => {
    mockTools = ['deep_research', 'web_search'];
    const { result } = setup();

    act(() => result.current.setCurrentSessionId('optimistic-session-1234'));
    act(() => result.current.setCurrentSessionId('notebook-a'));
    act(() => vi.advanceTimersByTime(5000));

    expect(mockSetLLM).not.toHaveBeenCalled();
    expect(mockToast.info).not.toHaveBeenCalled();
  });

  it('drops deep_research when the user opens another notebook while a new chat still has its optimistic id', async () => {
    mockTools = ['deep_research', 'web_search'];
    const { result } = setup();

    act(() => result.current.setCurrentSessionId('optimistic-session-1234'));
    await act(() => result.current.changeSession('notebook-b'));

    expect(mockSetLLM).toHaveBeenCalledWith({ tools: ['web_search'] });
    act(() => vi.advanceTimersByTime(1000));
    expect(mockToast.info).toHaveBeenCalledTimes(1);
    expect(mockToast.info).toHaveBeenCalledWith(DEEP_RESEARCH_TOAST);
  });

  it('leaves the tools alone and shows no toast when deep_research is not enabled', () => {
    mockTools = ['web_search'];
    const { result } = setup();

    act(() => result.current.setCurrentSessionId('notebook-a'));
    act(() => result.current.setCurrentSessionId('notebook-b'));
    act(() => vi.advanceTimersByTime(5000));

    expect(mockSetLLM).not.toHaveBeenCalled();
    expect(mockToast.info).not.toHaveBeenCalled();
  });
});

describe('SessionsContext - a notebook that 404s on open', () => {
  const notFound = { isAxiosError: true, response: { status: 404 } };

  afterEach(() => {
    window.history.pushState({}, '', '/');
  });

  it.each([
    ['its own page, which explains it', '/notebooks/gone', 0],
    ['another page', '/new', 1],
  ])('toasts correctly on %s', async (_label, path, count) => {
    window.history.pushState({}, '', path);
    vi.mocked(getOrFetchSession).mockRejectedValueOnce(notFound);
    mockToast.error.mockReset();
    const { result } = setup();

    await act(() => result.current.changeSession('gone'));

    expect(mockToast.error).toHaveBeenCalledTimes(count);
  });

  it('stays quiet when the notebook route leaves the page before the fetch rejects', async () => {
    window.history.pushState({}, '', '/notebooks/gone');
    vi.mocked(getOrFetchSession).mockImplementationOnce(async () => {
      window.history.pushState({}, '', '/new');
      throw notFound;
    });
    mockToast.error.mockReset();
    const { result } = setup();

    await act(() => result.current.changeSession('gone'));

    expect(mockToast.error).not.toHaveBeenCalled();
  });
});
