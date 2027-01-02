import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render } from '@testing-library/react';

// Mocks
const mockNavigate = vi.fn();
let paramsValue: Record<string, unknown> = { id: 'sess-1' };

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
  useParams: () => paramsValue,
}));

const toastError = vi.fn();
vi.mock('sonner', () => ({
  toast: { error: (...args: unknown[]) => toastError(...args) },
}));

const queryClient = { removeQueries: vi.fn() };
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => queryClient,
}));
const updateSessionsQueryData = vi.fn();

// useGetSession is the unit under test's input - control its result per test.
let sessionQuery: Record<string, unknown> = {};
vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetSession: () => sessionQuery,
  updateSessionsQueryData: (...args: unknown[]) => updateSessionsQueryData(...args),
}));

vi.mock('@client/app/hooks/useDocumentTitle', () => ({
  useDocumentTitle: () => undefined,
}));
vi.mock('@client/app/hooks/useUnreadProactiveMessages', () => ({
  useMarkSessionViewed: () => undefined,
}));

let pendingOptimisticId: string | null = null;
const clearSessionScopedViewerState = vi.fn();
vi.mock('@client/app/hooks/useSessionLayout', () => ({
  clearSessionScopedViewerState: () => clearSessionScopedViewerState(),
  default: (selector: (s: { pendingOptimisticId: string | null }) => unknown) => selector({ pendingOptimisticId }),
}));

vi.mock('@client/app/utils/llm', () => ({
  isOptimisticId: (id: string) => id.startsWith('optimistic-'),
}));

import NotebookPage from './$id';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { markDeleting, unmarkDeleting, useDeletingSessions } from '@client/app/hooks/data/deletingSessions';

const notFoundError = { isAxiosError: true, response: { status: 404 } };

beforeEach(() => {
  mockNavigate.mockClear();
  toastError.mockClear();
  updateSessionsQueryData.mockClear();
  queryClient.removeQueries.mockClear();
  clearSessionScopedViewerState.mockClear();
  paramsValue = { id: 'sess-1' };
  pendingOptimisticId = null;
  sessionQuery = {};
  useDeletingSessions.setState({ ids: new Set<string>() });
});

describe('NotebookPage not-found handling', () => {
  it('redirects to /new and toasts when the session 404s (inaccessible or missing)', () => {
    sessionQuery = { isLoading: false, isError: true, data: undefined, error: notFoundError };

    render(<NotebookPage />);

    expect(mockNavigate).toHaveBeenCalledWith({ to: '/new' });
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it('does not redirect while the session is still loading', () => {
    sessionQuery = { isLoading: true, isError: false, data: undefined, error: null };

    render(<NotebookPage />);

    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('does not redirect when the session loads successfully', () => {
    sessionQuery = { isLoading: false, isError: false, data: { id: 'sess-1', name: 'My notebook' }, error: null };

    render(<NotebookPage />);

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does not redirect during an optimistic→real session transition', () => {
    paramsValue = { id: 'optimistic-123' };
    sessionQuery = { isLoading: false, isError: false, data: undefined, error: null };

    render(<NotebookPage />);

    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('redirects to /new when the session resolves empty (200 with no data)', () => {
    sessionQuery = { isLoading: false, isError: false, data: undefined, error: null };

    render(<NotebookPage />);

    expect(mockNavigate).toHaveBeenCalledWith({ to: '/new' });
    // No error toast for a plain empty result - only the not-found path toasts.
    expect(toastError).not.toHaveBeenCalled();
  });

  it('fires the not-found toast and redirect at most once (StrictMode-safe)', () => {
    // StrictMode double-invokes effects in dev; the hasRedirectedRef guard must
    // keep the toast/navigate to a single occurrence.
    sessionQuery = { isLoading: false, isError: true, data: undefined, error: notFoundError };

    render(
      <React.StrictMode>
        <NotebookPage />
      </React.StrictMode>
    );

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledTimes(1);
  });

  it('does not re-fire the redirect when the query result is a new reference with unchanged values', () => {
    sessionQuery = { isLoading: false, isError: true, data: undefined, error: notFoundError };

    const { rerender } = render(<NotebookPage />);
    // Simulate React Query handing back a fresh result object with identical values.
    sessionQuery = { isLoading: false, isError: true, data: undefined, error: { ...notFoundError } };
    rerender(<NotebookPage />);

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledTimes(1);
  });
});

describe('NotebookPage when access ends while the notebook is open', () => {
  const loaded = { id: 'sess-1', name: 'Shared notebook' };

  it('leaves with one message and drops the notebook from the lists', async () => {
    sessionQuery = { isLoading: false, isError: false, data: loaded, error: null };
    const { rerender } = render(<NotebookPage />);

    sessionQuery = { isLoading: false, isError: true, data: loaded, error: notFoundError };
    rerender(<NotebookPage />);

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith('This notebook is no longer available.');
    expect(updateSessionsQueryData).toHaveBeenCalledWith(queryClient, 'delete', loaded);
    expect(mockNavigate).toHaveBeenCalledWith({ to: '/new' });
    await vi.waitFor(() =>
      expect(queryClient.removeQueries).toHaveBeenCalledWith({ queryKey: ['sessions', 'sess-1'], exact: true })
    );
  });

  it('drops the cached attachments and the open preview only once the navigation has finished', async () => {
    let arrive = () => {};
    mockNavigate.mockReturnValueOnce(new Promise<void>(resolve => (arrive = resolve)));
    sessionQuery = { isLoading: false, isError: true, data: loaded, error: notFoundError };
    render(<NotebookPage />);

    await act(async () => {});
    expect(mockNavigate).toHaveBeenCalledWith({ to: '/new' });
    expect(queryClient.removeQueries).not.toHaveBeenCalled();
    expect(clearSessionScopedViewerState).not.toHaveBeenCalled();

    await act(async () => arrive());
    expect(queryClient.removeQueries).toHaveBeenCalledWith({
      queryKey: fabFileKeys.ownBySession('sess-1'),
      exact: true,
    });
    expect(clearSessionScopedViewerState).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a network error', { isAxiosError: true }],
    ['a server error', { isAxiosError: true, response: { status: 503 } }],
  ])('stays on the notebook after %s', (_label, error) => {
    sessionQuery = { isLoading: false, isError: true, data: loaded, error };

    render(<NotebookPage />);

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe('NotebookPage while this tab deletes the notebook', () => {
  const loaded = { id: 'sess-1', name: 'My notebook' };

  it.each([
    ['with data', loaded],
    ['without data', undefined],
  ])('ignores the 404 %s', (_label, data) => {
    markDeleting(['sess-1']);
    sessionQuery = { isLoading: false, isError: true, data, error: notFoundError };

    render(<NotebookPage />);

    expect(toastError).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('handles the 404 once the id is released, as after a failed delete', () => {
    markDeleting(['sess-1']);
    sessionQuery = { isLoading: false, isError: true, data: loaded, error: notFoundError };
    render(<NotebookPage />);

    act(() => {
      unmarkDeleting(['sess-1']);
    });

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith({ to: '/new' });
  });
});
