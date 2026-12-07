// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { useAddSessionsToProject, useRemoveSessionsFromProject } from './projects';

const h = vi.hoisted(() => ({
  post: vi.fn(),
  del: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: vi.fn(), post: h.post, delete: h.del },
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: h.toastSuccess, error: h.toastError } }));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

describe('project notebook toasts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('says notebooks when adding to a project succeeds', async () => {
    h.post.mockResolvedValue({ data: [] });
    const { result } = renderHook(() => useAddSessionsToProject(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ projectId: 'p1', sessionIds: ['s1'] });
    });
    expect(h.toastSuccess).toHaveBeenCalledWith('Notebooks added to project successfully');
  });

  it('says notebooks when adding to a project fails', async () => {
    h.post.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useAddSessionsToProject(), { wrapper });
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
    const { result } = renderHook(() => useAddSessionsToProject(), { wrapper });
    act(() => {
      result.current.mutate({ projectId: 'p1', sessionIds: ['s1'] });
    });
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Not allowed to attach that notebook'));
  });

  it('says notebooks when removing from a project succeeds', async () => {
    h.del.mockResolvedValue({ data: { id: 'p1' } });
    const { result } = renderHook(() => useRemoveSessionsFromProject(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ projectId: 'p1', sessionIds: ['s1'] });
    });
    expect(h.toastSuccess).toHaveBeenCalledWith('Notebooks removed from project successfully');
  });

  it('says notebooks when removing from a project fails', async () => {
    h.del.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useRemoveSessionsFromProject(), { wrapper });
    act(() => {
      result.current.mutate({ projectId: 'p1', sessionIds: ['s1'] });
    });
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Failed to remove notebooks from project'));
  });
});
