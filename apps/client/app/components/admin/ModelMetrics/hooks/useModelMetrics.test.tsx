import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AdminIdentity } from '@bike4mind/common';

const mockGet = vi.fn();
let mockUser: AdminIdentity | null = null;

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: (...args: unknown[]) => mockGet(...args) },
}));
// The store derives isAdmin from currentUser, so the fake carries both.
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: <T,>(selector: (state: { currentUser: AdminIdentity | null; isAdmin: boolean }) => T) =>
    selector({ currentUser: mockUser, isAdmin: mockUser?.isAdmin === true }),
}));

import { useModelMetrics } from './useModelMetrics';

const renderMetricsHook = () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(() => useModelMetrics(), { wrapper });
};

describe('useModelMetrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue({ data: [] });
  });

  it.each([
    ['a full admin', { isAdmin: true }],
    ['a support:read delegate', { isAdmin: false, adminPermissions: ['support:read'] }],
  ])('loads the metrics for %s', async (_label, user) => {
    mockUser = user;
    const { result } = renderMetricsHook();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockGet).toHaveBeenCalledWith('/api/admin/model-metrics');
  });

  it.each([
    ['a delegate without support:read', { isAdmin: false, adminPermissions: ['users:moderate'] }],
    ['a signed-out user', null],
  ])('stays idle for %s', (_label, user) => {
    mockUser = user;
    const { result } = renderMetricsHook();
    expect(result.current.fetchStatus).toBe('idle');
    expect(mockGet).not.toHaveBeenCalled();
  });
});
