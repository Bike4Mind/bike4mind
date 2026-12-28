// @vitest-environment jsdom
import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { useAddSessionsToProject, useDeleteProject, useRemoveSessionsFromProject, useSearchProjects } from './projects';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: h.get, post: h.post, delete: h.del },
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: h.toastSuccess, error: h.toastError } }));

const TestWrapper = ({ children }: { children: React.ReactNode }) => {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retryDelay: 0 }, mutations: { retry: false } } })
  );
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
};

describe('project notebook toasts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('says notebooks when adding to a project succeeds', async () => {
    h.post.mockResolvedValue({ data: [] });
    const { result } = renderHook(() => useAddSessionsToProject(), { wrapper: TestWrapper });
    await act(async () => {
      await result.current.mutateAsync({ projectId: 'p1', sessionIds: ['s1'] });
    });
    expect(h.toastSuccess).toHaveBeenCalledWith('Notebooks added to project successfully');
  });

  it('says notebooks when adding to a project fails', async () => {
    h.post.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useAddSessionsToProject(), { wrapper: TestWrapper });
    act(() => {
      result.current.mutate({ projectId: 'p1', sessionIds: ['s1'] });
    });
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Failed to add notebooks to project'));
  });

  it('shows the server message when adding to a project is refused', async () => {
    h.post.mockRejectedValue(
      new AxiosError('refused', '403', undefined, undefined, {
        data: { error: 'Not allowed to attach that notebook' },
      } as never)
    );
    const { result } = renderHook(() => useAddSessionsToProject(), { wrapper: TestWrapper });
    act(() => {
      result.current.mutate({ projectId: 'p1', sessionIds: ['s1'] });
    });
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Not allowed to attach that notebook'));
  });

  it('says notebooks when removing from a project succeeds', async () => {
    h.del.mockResolvedValue({ data: { id: 'p1' } });
    const { result } = renderHook(() => useRemoveSessionsFromProject(), { wrapper: TestWrapper });
    await act(async () => {
      await result.current.mutateAsync({ projectId: 'p1', sessionIds: ['s1'] });
    });
    expect(h.toastSuccess).toHaveBeenCalledWith('Notebooks removed from project successfully');
  });

  it('says notebooks when removing from a project fails', async () => {
    h.del.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useRemoveSessionsFromProject(), { wrapper: TestWrapper });
    act(() => {
      result.current.mutate({ projectId: 'p1', sessionIds: ['s1'] });
    });
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Failed to remove notebooks from project'));
  });
});

describe('useSearchProjects', () => {
  beforeEach(() => {
    h.get.mockReset();
    h.del.mockReset();
  });

  it('loads every project across pages, in order and without repeats', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `p${20 - i}`);
    // Pages the way ProjectModel.searchAccessible does.
    h.get.mockImplementation(async (_url: string, { params }: { params: { pagination: Record<string, number> } }) => {
      const { page, limit } = params.pagination;
      const start = (page - 1) * limit;
      return {
        data: { data: ids.slice(start, start + limit).map(id => ({ id })), hasMore: ids.length > start + limit },
      };
    });
    const { result } = renderHook(
      () => useSearchProjects('', { favorite: false }, { by: 'createdAt', direction: 'desc' }),
      { wrapper: TestWrapper }
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    for (let i = 0; i < 5 && result.current.hasNextPage; i++) {
      await act(async () => {
        await result.current.fetchNextPage();
      });
    }

    await waitFor(() => expect(result.current.hasNextPage).toBe(false));
    expect(result.current.data?.pages.flatMap(page => page.data.map(project => project.id))).toEqual(ids);
  });

  it('keeps the previous page on error and can retry the same page', async () => {
    const firstPage = { data: { data: [{ id: 'first' }], hasMore: true } };
    const secondPage = { data: { data: [{ id: 'second' }], hasMore: false } };
    h.get.mockResolvedValueOnce(firstPage).mockRejectedValue(new Error('Unavailable'));
    const { result } = renderHook(
      () => useSearchProjects('example', {}, { by: 'updatedAt', direction: 'desc' }, { propagateErrors: true }),
      { wrapper: TestWrapper }
    );
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    expect(result.current.isFetchNextPageError).toBe(false);

    await act(async () => {
      await result.current.fetchNextPage();
    });

    await waitFor(() => expect(result.current.isFetchNextPageError).toBe(true));
    expect(result.current.hasNextPage).toBe(true);
    expect(result.current.data?.pages).toEqual([firstPage.data]);
    h.get.mockResolvedValue(secondPage);

    await act(async () => {
      await result.current.fetchNextPage();
    });

    await waitFor(() => expect(result.current.data?.pages).toEqual([firstPage.data, secondPage.data]));
    expect(h.get).toHaveBeenLastCalledWith(
      '/api/projects',
      expect.objectContaining({
        params: expect.objectContaining({ search: 'example', pagination: { page: 2, limit: 8 } }),
      })
    );
  });

  it('cancels a superseded search and starts the new term at the first page', async () => {
    const firstRequest = vi.fn<(signal: AbortSignal) => void>();
    h.get.mockImplementationOnce(
      (_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          firstRequest(signal);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    h.get.mockResolvedValue({ data: { data: [{ id: 'new-result' }], hasMore: false } });
    const { result, rerender } = renderHook(
      ({ search }) => useSearchProjects(search, {}, { by: 'updatedAt', direction: 'desc' }),
      { wrapper: TestWrapper, initialProps: { search: 'old' } }
    );
    await waitFor(() => expect(firstRequest).toHaveBeenCalledOnce());

    rerender({ search: 'new' });

    await waitFor(() => expect(result.current.data?.pages[0].data[0]?.id).toBe('new-result'));
    expect(firstRequest.mock.calls[0]?.[0].aborted).toBe(true);
    expect(h.get).toHaveBeenLastCalledWith(
      '/api/projects',
      expect.objectContaining({ params: expect.objectContaining({ search: 'new', pagination: { page: 1, limit: 8 } }) })
    );
  });

  it('refreshes offset boundaries after deleting a project from the first page', async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `p${index + 1}`);
    h.get.mockImplementation(
      async (_url: string, { params }: { params: { pagination: { page: number; limit: number } } }) => {
        const { page, limit } = params.pagination;
        const start = (page - 1) * limit;
        return {
          data: { data: ids.slice(start, start + limit).map(id => ({ id })), hasMore: ids.length > start + limit },
        };
      }
    );
    h.del.mockImplementation(async () => {
      ids.shift();
      return { data: undefined };
    });
    const { result } = renderHook(
      () => ({
        projects: useSearchProjects('', {}, { by: 'updatedAt', direction: 'desc' }),
        removeProject: useDeleteProject(),
      }),
      { wrapper: TestWrapper }
    );
    await waitFor(() => expect(result.current.projects.hasNextPage).toBe(true));

    await act(async () => {
      await result.current.removeProject.mutateAsync('p1');
    });

    await waitFor(() => expect(result.current.projects.data?.pages[0].data.at(-1)?.id).toBe('p9'));
    await act(async () => {
      await result.current.projects.fetchNextPage();
    });

    await waitFor(() =>
      expect(result.current.projects.data?.pages.flatMap(page => page.data.map(project => project.id))).toEqual(ids)
    );
  });
});
