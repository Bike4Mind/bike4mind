import type { FileRepairRetryResult, FileRepairSummary, VectorizeFailureCause } from '@bike4mind/common';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import { adminActionCountsQueryKey } from './adminActionCounts';

export const fileRepairQueryKey = ['admin', 'file-repair'] as const;

export const useFileRepairSummary = () =>
  useQuery({
    queryKey: fileRepairQueryKey,
    queryFn: async ({ signal }) => (await api.get<FileRepairSummary>('/api/admin/file-repair', { signal })).data,
    // Keeps the "Again in N min" countdown and the counts current.
    refetchInterval: 60_000,
  });

export const useRetryFileRepairGroup = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { cause: VectorizeFailureCause; reason: string }) =>
      (await api.post<FileRepairRetryResult>('/api/admin/file-repair/retry-group', input)).data,
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: fileRepairQueryKey }),
        queryClient.invalidateQueries({ queryKey: adminActionCountsQueryKey }),
      ]),
  });
};
