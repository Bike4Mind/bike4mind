import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';

export interface OAuthGrant {
  clientId: string;
  clientName: string;
  scopes: string[];
  approvedAt: string;
  /** Monthly credit cap on what this app may spend; null = no cap. */
  monthlySpendCap: number | null;
  monthSpentCredits: number;
}

export const OAUTH_GRANTS_QUERY_KEY = ['oauth-grants'] as const;

export function useOAuthGrants() {
  return useQuery({
    queryKey: OAUTH_GRANTS_QUERY_KEY,
    queryFn: async () => {
      const response = await api.get<{ grants: OAuthGrant[] }>('/api/oauth/grants');
      return response.data.grants;
    },
  });
}

export function useRevokeOAuthGrant() {
  const queryClient = useQueryClient();
  return useMutation<{ revoked: boolean; clientId: string }, Error, { clientId: string }>({
    mutationFn: async ({ clientId }) => {
      const response = await api.delete(`/api/oauth/grants/${encodeURIComponent(clientId)}`);
      return response.data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: OAUTH_GRANTS_QUERY_KEY }),
  });
}

/** PATCH /api/oauth/grants/[clientId]: sets or clears (null) the app's monthly credit cap. */
export function useSetOAuthGrantSpendCap() {
  const queryClient = useQueryClient();
  return useMutation<
    { clientId: string; monthlySpendCap: number | null; monthSpentCredits: number },
    Error,
    { clientId: string; monthlySpendCap: number | null }
  >({
    mutationFn: async ({ clientId, monthlySpendCap }) => {
      const response = await api.patch(`/api/oauth/grants/${encodeURIComponent(clientId)}`, { monthlySpendCap });
      return response.data;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: OAUTH_GRANTS_QUERY_KEY }),
  });
}
