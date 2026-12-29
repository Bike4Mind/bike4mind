import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { adminActionCountsQueryKey } from './adminActionCounts';
import { fileRepairQueryKey, useRetryFileRepairGroup } from './fileRepair';

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: vi.fn().mockRejectedValue(new Error('429')) } }));

describe('useRetryFileRepairGroup', () => {
  it('refreshes the counts and the sidebar badge, also after a refused retry', async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useRetryFileRepairGroup(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });

    await expect(result.current.mutateAsync({ cause: 'database', reason: 'Cause is fixed' })).rejects.toThrow('429');

    expect(invalidate).toHaveBeenCalledWith({ queryKey: fileRepairQueryKey });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: adminActionCountsQueryKey });
  });
});
