import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { ADMIN_ASSISTANT_SURFACE } from '@bike4mind/common';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post } }));

import { useAdminAssistantSession } from './useAdminAssistantSession';

function renderWithClient(enabled: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  return renderHook(() => useAdminAssistantSession(enabled), { wrapper });
}

const CREATE_BODY = { name: 'Admin Assistant', surface: ADMIN_ASSISTANT_SURFACE };

describe('useAdminAssistantSession', () => {
  beforeEach(() => {
    localStorage.clear();
    h.get.mockReset();
    h.post.mockReset();
  });

  it("reuses the admin's server-side current conversation", async () => {
    h.get.mockResolvedValue({ data: { sessionId: 'current' } });

    const { result } = renderWithClient(true);

    await waitFor(() => expect(result.current.sessionId).toBe('current'));
    expect(h.get).toHaveBeenCalledWith('/api/admin/assistant/session');
    expect(h.post).not.toHaveBeenCalled();
  });

  it('creates a conversation when the admin has none', async () => {
    h.get.mockResolvedValue({ data: { sessionId: null } });
    h.post.mockResolvedValue({ data: { id: 'new-session' } });

    const { result } = renderWithClient(true);

    await waitFor(() => expect(result.current.sessionId).toBe('new-session'));
    expect(h.post).toHaveBeenCalledExactlyOnceWith('/api/sessions/create', CREATE_BODY);
  });

  it('never keeps the conversation in localStorage', async () => {
    h.get.mockResolvedValue({ data: { sessionId: 'current' } });

    const { result } = renderWithClient(true);

    await waitFor(() => expect(result.current.sessionId).toBe('current'));
    expect(localStorage.length).toBe(0);
  });

  it('starts a new conversation and makes it current', async () => {
    h.get.mockResolvedValue({ data: { sessionId: 'current' } });
    h.post.mockResolvedValue({ data: { id: 'fresh' } });

    const { result } = renderWithClient(true);
    await waitFor(() => expect(result.current.sessionId).toBe('current'));

    act(() => result.current.startNewConversation());

    await waitFor(() => expect(result.current.sessionId).toBe('fresh'));
    expect(h.post).toHaveBeenCalledExactlyOnceWith('/api/sessions/create', CREATE_BODY);
  });

  it('does nothing when disabled', async () => {
    const { result } = renderWithClient(false);

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(result.current.sessionId).toBeNull();
    expect(h.get).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });
});
