import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useAdminUsersBulkExecute,
  useAdminUsersBulkUndo,
} from '@client/app/components/admin/Users/List/useAdminUsersBulk';
import { adminActionCountsQueryKey } from './adminActionCounts';
import { useConfirmedStillActive, useKeepDetectionAccountActive } from './shadowDetections';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: mocks.get, post: mocks.post } }));

const renderWithNotice = <T,>(useWrite: () => T) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(adminActionCountsQueryKey, {});
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => ({ notice: useConfirmedStillActive(), write: useWrite() }), { wrapper });
  return { queryClient, result };
};

const expectRecount = async (queryClient: QueryClient) => {
  await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
  expect(queryClient.getQueryState(adminActionCountsQueryKey)?.isInvalidated).toBe(true);
};

beforeEach(() => {
  mocks.get.mockReset().mockResolvedValue({ data: { userIds: [], cases: [], kept: [] } });
  mocks.post.mockReset().mockResolvedValue({ data: {} });
});

describe('accounts still active in confirmed cases', () => {
  it('recounts the notice and the sidebar badge after "Keep active"', async () => {
    const { queryClient, result } = renderWithNotice(useKeepDetectionAccountActive);
    await waitFor(() => expect(result.current.notice.isSuccess).toBe(true));

    await act(() =>
      result.current.write.mutateAsync({ userId: 'a'.repeat(24), action: 'keep', reason: 'Known customer' })
    );

    await expectRecount(queryClient);
  });

  it('recounts both after a bulk suspend', async () => {
    const { queryClient, result } = renderWithNotice(useAdminUsersBulkExecute);
    await waitFor(() => expect(result.current.notice.isSuccess).toBe(true));

    await act(() => result.current.write.mutateAsync({} as Parameters<typeof result.current.write.mutateAsync>[0]));

    await expectRecount(queryClient);
  });

  it('recounts both after a bulk suspend is undone', async () => {
    const { queryClient, result } = renderWithNotice(useAdminUsersBulkUndo);
    await waitFor(() => expect(result.current.notice.isSuccess).toBe(true));

    await act(() => result.current.write.mutateAsync('batch-1'));

    await expectRecount(queryClient);
  });
});
