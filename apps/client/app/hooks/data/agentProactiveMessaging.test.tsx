import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({ put: vi.fn(), delete: vi.fn(), post: vi.fn(), error: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { put: h.put, delete: h.delete, post: h.post } }));
vi.mock('sonner', () => ({ toast: { error: h.error, success: vi.fn() } }));

import { useUpdateAgentProactiveConfig } from './agentProactiveMessaging';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

describe('proactive messaging errors', () => {
  it('shows the text the API returned', async () => {
    h.put.mockRejectedValue({ isAxiosError: true, response: { status: 404, data: { error: 'Agent not found' } } });
    const { result } = renderHook(() => useUpdateAgentProactiveConfig(), { wrapper });

    await act(() =>
      result.current
        .mutateAsync({ sessionId: 's1', agentId: 'a1', proactiveMessaging: {} as never })
        .catch(() => undefined)
    );

    expect(h.error).toHaveBeenCalledWith('Agent not found');
  });
});
