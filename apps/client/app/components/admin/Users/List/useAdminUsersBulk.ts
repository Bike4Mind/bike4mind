import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import { adminUsersQueryKey } from './useAdminUsersList';
import type {
  AdminUsersBulkExecuteRequest,
  AdminUsersBulkPreview,
  AdminUsersBulkPreviewRequest,
  AdminUsersBulkResult,
  AdminUsersBulkUndoResult,
} from '@bike4mind/server-utils/app/utils/adminUsersBulk';
import type { ApprovalPendingResponse } from '@client/app/hooks/data/adminApprovals';
import { adminActionCountsQueryKey } from '@client/app/hooks/data/adminActionCounts';
import { SHADOW_DETECTIONS_QUERY_KEY } from '@client/app/hooks/data/shadowDetections';

// Detections list each case's account status and build their briefs from it; the sidebar badge counts them.
const invalidateAfterWrite = (queryClient: ReturnType<typeof useQueryClient>) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: adminUsersQueryKey }),
    queryClient.invalidateQueries({ queryKey: SHADOW_DETECTIONS_QUERY_KEY }),
    queryClient.invalidateQueries({ queryKey: adminActionCountsQueryKey }),
  ]);

/** Dry run: writes nothing. `null` keeps it idle while the dialog's inputs are incomplete. */
export function useAdminUsersBulkPreview(request: AdminUsersBulkPreviewRequest | null) {
  return useQuery({
    queryKey: ['admin-users-bulk-preview', request],
    queryFn: async () => {
      const { data } = await api.post<AdminUsersBulkPreview>('/api/admin/users/bulk/preview', request);
      return data;
    },
    enabled: request !== null,
    staleTime: 0,
    gcTime: 0,
  });
}

export function useAdminUsersBulkExecute() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (request: AdminUsersBulkExecuteRequest) => {
      const { data } = await api.post<AdminUsersBulkResult | ApprovalPendingResponse>(
        '/api/admin/users/bulk/execute',
        request
      );
      return data;
    },
    onSettled: () => invalidateAfterWrite(queryClient),
  });
}

export function useAdminUsersBulkUndo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (batchId: string) => {
      const { data } = await api.post<AdminUsersBulkUndoResult>('/api/admin/users/bulk/undo', { batchId });
      return data;
    },
    onSettled: () => invalidateAfterWrite(queryClient),
  });
}
