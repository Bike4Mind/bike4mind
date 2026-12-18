import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { mockGet, mockPost } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: (...a: unknown[]) => mockGet(...a), post: (...a: unknown[]) => mockPost(...a) },
}));

import { useDecideMcpConfirmation, useMcpConfirmation } from './mcpConfirmations';

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

// A route param is decoded, so a crafted confirm link can carry `/` and `..` into the id.
const crafted = '../../../api/x?';

beforeEach(() => vi.clearAllMocks());

describe('mcp confirmation hooks', () => {
  it('reads the confirmation with the id encoded as one path segment', async () => {
    mockGet.mockResolvedValue({ data: { id: crafted } });
    const { result } = renderHook(() => useMcpConfirmation(crafted), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith('/api/v1/mcp-confirmations/..%2F..%2F..%2Fapi%2Fx%3F');
  });

  it('answers the confirmation with the id encoded as one path segment', async () => {
    mockPost.mockResolvedValue({ data: { id: crafted } });
    const { result } = renderHook(() => useDecideMcpConfirmation(crafted), { wrapper });
    await act(async () => {
      await result.current.mutateAsync('approve');
    });
    expect(mockPost).toHaveBeenCalledWith('/api/v1/mcp-confirmations/..%2F..%2F..%2Fapi%2Fx%3F/approve');
  });
});
