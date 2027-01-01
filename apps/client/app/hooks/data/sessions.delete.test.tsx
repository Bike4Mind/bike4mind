import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const api = vi.hoisted(() => ({ deleteOne: vi.fn(), deleteMany: vi.fn() }));
vi.mock('@client/app/utils/sessionsAPICalls', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteSessionFromServer: api.deleteOne,
  bulkDeleteSessionsFromServer: api.deleteMany,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import { useDeleteSession, useDeleteSessions } from './sessions';
import { DELETED_ID_HOLD_MS, useDeletingSessions } from './deletingSessions';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);
const held = () => [...useDeletingSessions.getState().ids];

const cases = [
  {
    name: 'useDeleteSession',
    request: api.deleteOne,
    useRun: () => {
      const { mutateAsync } = useDeleteSession();
      return () => mutateAsync('a');
    },
  },
  {
    name: 'useDeleteSessions',
    request: api.deleteMany,
    useRun: () => {
      const { mutateAsync } = useDeleteSessions();
      return () => mutateAsync(['a']);
    },
  },
];

beforeEach(() => {
  vi.useFakeTimers();
  useDeletingSessions.setState({ ids: new Set<string>() });
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each(cases)('$name records what it is deleting', ({ request, useRun }) => {
  it('records the id before the request and holds it for a while after success', async () => {
    let heldAtRequest: string[] = [];
    request.mockImplementationOnce(async () => {
      heldAtRequest = held();
      return { deletedCount: 1, newLastNotebookId: null };
    });
    const { result } = renderHook(useRun, { wrapper });

    await act(() => result.current());

    expect(heldAtRequest).toEqual(['a']);
    expect(held()).toEqual(['a']);
    act(() => {
      vi.advanceTimersByTime(DELETED_ID_HOLD_MS);
    });
    expect(held()).toEqual([]);
  });

  it('forgets the id when the delete fails', async () => {
    request.mockRejectedValueOnce(new Error('nope'));
    const { result } = renderHook(useRun, { wrapper });

    await act(() => expect(result.current()).rejects.toThrow('nope'));

    expect(held()).toEqual([]);
  });
});
