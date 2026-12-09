import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { generateNewSession } from '@client/app/utils/sessionsAPICalls';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';
import { useCreateNewSession } from './sessions';

vi.mock('@client/app/utils/sessionsAPICalls', async () => ({
  ...(await vi.importActual<object>('@client/app/utils/sessionsAPICalls')),
  generateNewSession: vi.fn(),
}));
vi.mock('@client/app/contexts/SessionsContext', async () => ({
  ...(await vi.importActual<object>('@client/app/contexts/SessionsContext')),
  useSessions: () => ({ workBenchAgents: [] }),
  useWorkBenchFiles: () => [],
}));
vi.mock('@client/app/contexts/UserContext', () => {
  const useUser = () => ({ currentUser: { id: 'u1' } });
  useUser.getState = () => ({ currentUser: { id: 'u1' } });
  return { useUser };
});
vi.mock('@client/app/contexts/LLMContext', async () => ({
  ...(await vi.importActual<object>('@client/app/contexts/LLMContext')),
  useLLM: () => 'gpt-test',
}));
vi.mock('@tanstack/react-router', async () => ({
  ...(await vi.importActual<object>('@tanstack/react-router')),
  useSearch: () => ({}),
}));

const renderCreate = () => {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(() => useCreateNewSession(), { wrapper }).result;
};

describe('useCreateNewSession - Temporary chat switch', () => {
  beforeEach(() => {
    vi.mocked(generateNewSession).mockReset();
    vi.mocked(generateNewSession).mockResolvedValue({ id: 's1', retentionMode: 'temporary' } as never);
  });

  it('asks for a temporary chat while the switch is on, then resets the switch', async () => {
    useTemporaryChat.setState({ enabled: true, restored: false });
    await renderCreate().current.mutateAsync();
    expect(vi.mocked(generateNewSession).mock.calls[0][6]).toEqual({ retentionMode: 'temporary' });
    expect(useTemporaryChat.getState().enabled).toBe(false);
  });

  it('creates an ordinary notebook while the switch is off', async () => {
    useTemporaryChat.setState({ enabled: false, restored: false });
    await renderCreate().current.mutateAsync();
    expect(vi.mocked(generateNewSession).mock.calls[0][6]).toEqual({ retentionMode: undefined });
  });
});
