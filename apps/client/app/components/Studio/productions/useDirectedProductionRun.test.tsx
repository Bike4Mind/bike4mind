import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentExecutionStore } from '@client/app/stores/useAgentExecutionStore';
import { useDirectedProductionRun } from './useDirectedProductionRun';

const ID = 'c'.repeat(24);
const DETAIL_KEY = ['studioCompositions', 'detail', ID];

const store = () => useAgentExecutionStore.getState();

const toolResult = (toolName: string, iteration: number) =>
  store().appendIteration('e1', {
    iteration,
    step: { type: 'observation', content: 'ok', metadata: { toolName, timestamp: iteration } },
    isComplete: false,
    receivedAt: iteration,
  });

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
};

const renderRun = () => {
  const queryClient = new QueryClient();
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const view = renderHook(() => useDirectedProductionRun(ID), { wrapper });
  const detailRefetches = () =>
    invalidate.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(DETAIL_KEY))
      .length;
  return { ...view, invalidate, detailRefetches };
};

beforeEach(() => {
  store().clearAll();
});

describe('useDirectedProductionRun', () => {
  it('is unlocked with no run, and for a run directing another production', () => {
    const { result } = renderRun();
    expect(result.current).toEqual({ executionId: null, isLocked: false });

    act(() => {
      store().markDirectedSession('s1', 'd'.repeat(24));
      store().startExecution('e1', 's1');
    });
    expect(result.current.isLocked).toBe(false);
  });

  it('locks while a run directs this production and re-fetches after each production tool result', () => {
    const { result, detailRefetches } = renderRun();
    act(() => {
      store().markDirectedSession('s1', ID);
      store().startExecution('e1', 's1');
    });
    expect(result.current).toEqual({ executionId: 'e1', isLocked: true });
    expect(detailRefetches()).toBe(0);

    act(() => toolResult('production_storyboard', 0));
    expect(detailRefetches()).toBe(1);
    act(() => toolResult('web_search', 1));
    expect(detailRefetches()).toBe(1);
    act(() => toolResult('production_generate_shot', 2));
    expect(detailRefetches()).toBe(2);
  });

  it.each([
    ['completes', () => store().markCompleted('e1', 'done', 0)],
    ['fails', () => store().markFailed('e1', 'agent_error')],
    ['is stopped', () => store().markAborted('e1')],
  ])('unlocks once the latest version has loaded after the run %s', async (_label, end) => {
    const { result, invalidate, detailRefetches } = renderRun();
    act(() => {
      store().markDirectedSession('s1', ID);
      store().startExecution('e1', 's1');
    });
    const refetch = deferred();
    invalidate.mockImplementation(() => refetch.promise);

    act(end);
    expect(detailRefetches()).toBe(1);
    expect(result.current).toEqual({ executionId: null, isLocked: true });

    await act(async () => refetch.resolve());
    expect(result.current.isLocked).toBe(false);
  });
});
