import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiKeyExposureCeiling } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';

export interface OAuthGrant {
  clientId: string;
  clientName: string;
  /** 'connector' for an MCP connector (listed under Connected apps); 'app' for any other OAuth client. */
  kind: 'connector' | 'app';
  /** A connector's client_id host, or null. */
  clientHost: string | null;
  /** A connector's publish and share ceiling; null for other apps. */
  exposureCeiling: ApiKeyExposureCeiling | null;
  /** Last request through the grant (to five minutes); null when never used or not tracked. */
  lastUsedAt: string | null;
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
