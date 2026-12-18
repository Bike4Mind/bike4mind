// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useDeleteSpace, useJoinSpaceViaDomain, useLeaveSpace, useSpaces, type SpaceSummary } from './spaces';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  delete: vi.fn(),
  post: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get, delete: h.delete, post: h.post } }));
vi.mock('sonner', () => ({ toast: h.toast }));

const summary = (id: string): SpaceSummary => ({
  id,
  name: `Space ${id}`,
  description: null,
  parentOrganizationId: null,
  memberCount: 1,
  isOwner: true,
});

const SPACES = [summary('a'), summary('b'), summary('c')];

describe('useDeleteSpace', () => {
  let queryClient: QueryClient;
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    h.delete.mockResolvedValue({ status: 204 });
  });

  it('removes the deleted space from the cached list before the refetch returns', async () => {
    queryClient.setQueryData(['spaces', 'mine'], SPACES);
    // The refetch never settles, so only the cache edit can explain the list.
    h.get.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useDeleteSpace('b'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync();
    });

    const cached = queryClient.getQueryData<SpaceSummary[]>(['spaces', 'mine']);
    expect(cached?.map(s => s.id)).toEqual(['a', 'c']);
  });

  it('shows the rest of the list from a mounted useSpaces right after the delete', async () => {
    h.get.mockResolvedValueOnce({ data: SPACES });
    const list = renderHook(() => useSpaces(), { wrapper });
    await vi.waitFor(() => expect(list.result.current.data).toHaveLength(3));

    h.get.mockReturnValue(new Promise(() => {}));
    const remove = renderHook(() => useDeleteSpace('a'), { wrapper });
    await act(async () => {
      await remove.result.current.mutateAsync();
    });

    await vi.waitFor(() => expect(list.result.current.data?.map(s => s.id)).toEqual(['b', 'c']));
    expect(list.result.current.isFetching).toBe(true);
  });

  it('leaves an unloaded list undefined', async () => {
    const { result } = renderHook(() => useDeleteSpace('a'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(queryClient.getQueryData(['spaces', 'mine'])).toBeUndefined();
  });

  it('keeps the list when the delete fails', async () => {
    queryClient.setQueryData(['spaces', 'mine'], SPACES);
    h.delete.mockRejectedValue(new Error('nope'));
    const { result } = renderHook(() => useDeleteSpace('b'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync().catch(() => undefined);
    });

    expect(queryClient.getQueryData<SpaceSummary[]>(['spaces', 'mine'])).toHaveLength(3);
  });
});

describe('useLeaveSpace', () => {
  it('removes the left space from the cached list before the refetch returns', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    h.post.mockResolvedValue({ status: 204 });
    queryClient.setQueryData(['spaces', 'mine'], SPACES);
    h.get.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useLeaveSpace('b'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(queryClient.getQueryData<SpaceSummary[]>(['spaces', 'mine'])?.map(s => s.id)).toEqual(['a', 'c']);
  });
});

describe('useDeleteSpace toast', () => {
  it('confirms the delete with a toast', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    h.delete.mockResolvedValue({ status: 204 });
    h.get.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useDeleteSpace('a'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(h.toast.success).toHaveBeenCalledWith('Space deleted');
  });
});

describe('useJoinSpaceViaDomain', () => {
  it('refetches the domain suggestions when the join fails', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    h.post.mockRejectedValue(new Error('gone'));
    const { result } = renderHook(() => useJoinSpaceViaDomain(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync('s1').catch(() => undefined);
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['spaces', 'domain-suggestions'] });
  });
});
