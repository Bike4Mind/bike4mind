import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useSessionCacheMigration } from './useSessionCacheMigration';

type QuestPages = { pages: Array<{ data: Array<{ id: string; status: string; replies: string[] }> }> };

const setup = () => {
  const queryClient = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useSessionCacheMigration(), { wrapper });
  return { queryClient, migration: result.current };
};

describe('migrateQuests when frames already finished the quest under the real session', () => {
  it('does not overwrite a terminal quest in the real cache with the stale running tmp copy', () => {
    const { queryClient, migration } = setup();
    queryClient.setQueryData(['quests', 'session', 'tmp-1'], {
      pages: [{ data: [{ id: 'q-1', status: 'running', replies: [] }] }],
      pageParams: [{ page: 1 }],
    });
    queryClient.setQueryData(['quests', 'session', 'real-1'], {
      pages: [{ data: [{ id: 'q-1', status: 'done', replies: ['ok'] }] }],
      pageParams: [{ page: 1 }],
    });

    migration.migrateQuests('tmp-1', 'real-1', { keepTmp: true });

    const real = queryClient.getQueryData<QuestPages>(['quests', 'session', 'real-1']);
    expect(real?.pages[0].data).toEqual([expect.objectContaining({ id: 'q-1', status: 'done', replies: ['ok'] })]);
  });

  it('invalidates the real list when the migrated quest already finished, so credits are refetched', () => {
    const { queryClient, migration } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    queryClient.setQueryData(['quests', 'session', 'tmp-1'], {
      pages: [{ data: [{ id: 'q-1', status: 'done', replies: ['ok'] }] }],
      pageParams: [{ page: 1 }],
    });

    migration.migrateQuests('tmp-1', 'real-1');

    expect(spy).toHaveBeenCalledWith({ queryKey: ['quests', 'session', 'real-1'], exact: true });
  });

  it('does not invalidate the real list while the migrated quest is still running', () => {
    const { queryClient, migration } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    queryClient.setQueryData(['quests', 'session', 'tmp-1'], {
      pages: [{ data: [{ id: 'q-1', status: 'running', replies: [] }] }],
      pageParams: [{ page: 1 }],
    });

    migration.migrateQuests('tmp-1', 'real-1');

    expect(spy).not.toHaveBeenCalled();
  });

  it('still copies the tmp list when the real cache has nothing', () => {
    const { queryClient, migration } = setup();
    queryClient.setQueryData(['quests', 'session', 'tmp-1'], {
      pages: [{ data: [{ id: 'q-1', status: 'running', replies: [] }] }],
      pageParams: [{ page: 1 }],
    });

    migration.migrateQuests('tmp-1', 'real-1');

    const real = queryClient.getQueryData<QuestPages>(['quests', 'session', 'real-1']);
    expect(real?.pages[0].data).toEqual([expect.objectContaining({ id: 'q-1', status: 'running' })]);
    expect(queryClient.getQueryData(['quests', 'session', 'tmp-1'])).toBeUndefined();
  });
});
