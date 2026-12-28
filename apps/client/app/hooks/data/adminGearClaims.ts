import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import type { AdminGearClaim, AdminGearClaimResetResult, AdminGearClaims } from '@bike4mind/common';

const claimsPath = (userId: string) => `/api/admin/users/${encodeURIComponent(userId)}/gear-claims`;

export const useAdminGearClaims = (userId: string) =>
  useQuery({
    queryKey: ['admin', 'users', userId, 'gear-claims'],
    queryFn: async (): Promise<AdminGearClaim[]> => {
      const response = await api.get<AdminGearClaims>(claimsPath(userId));
      return response.data.claims;
    },
    staleTime: 1000 * 30,
  });

/** Resets one claim. Whatever the outcome, the claims, balance, ledger and Admin log refresh. */
export const useAdminResetGearClaim = (userId: string) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: Pick<AdminGearClaim, 'kind' | 'key'> & { reason: string }) => {
      const response = await api.post<AdminGearClaimResetResult>(`${claimsPath(userId)}/reset`, input);
      return response.data;
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'users', userId] }),
        queryClient.invalidateQueries({ queryKey: ['users', userId] }),
      ]),
  });
};
