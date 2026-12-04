import { api } from '@client/app/contexts/ApiContext';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AxiosError } from 'axios';
import type { McpConfirmationResource } from '@bike4mind/common';

/**
 * A publish action one of the user's API keys asked for above its exposure ceiling, served by
 * /api/v1/mcp-confirmations/{id} (mcpConfirmations.contract.ts). The confirm page reads it and answers it.
 */

const confirmationKey = (id: string) => ['mcp-confirmation', id] as const;

export function useMcpConfirmation(id: string, enabled = true) {
  return useQuery<McpConfirmationResource, AxiosError<McpConfirmationDecisionError>>({
    queryKey: confirmationKey(id),
    queryFn: async () =>
      (await api.get<McpConfirmationResource>(`/api/v1/mcp-confirmations/${encodeURIComponent(id)}`)).data,
    enabled,
    // A missing or foreign id is a 404 that will not change on retry; the page offers a manual retry otherwise.
    retry: false,
    // A page left open picks up an expiry or an answer from another tab.
    refetchOnWindowFocus: true,
  });
}

export interface McpConfirmationDecisionError {
  error?: string;
  errorCode?: string;
  policyAcceptanceRequired?: boolean;
}

export function useDecideMcpConfirmation(id: string) {
  const queryClient = useQueryClient();
  return useMutation<McpConfirmationResource, AxiosError<McpConfirmationDecisionError>, 'approve' | 'deny'>({
    mutationFn: async action =>
      (await api.post<McpConfirmationResource>(`/api/v1/mcp-confirmations/${encodeURIComponent(id)}/${action}`)).data,
    onSuccess: data => queryClient.setQueryData(confirmationKey(id), data),
    // A 409 means it lapsed or was answered elsewhere: reload so the page shows how it ended.
    onError: () => queryClient.invalidateQueries({ queryKey: confirmationKey(id) }),
  });
}
