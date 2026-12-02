import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ADMIN_ASSISTANT_SURFACE } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';

export const ADMIN_ASSISTANT_SESSION_QUERY_KEY = ['admin-assistant', 'current-session'] as const;

async function createAdminAssistantSession(): Promise<string> {
  // The server makes it temporary (resolveSessionRetentionMode); the client cannot ask otherwise.
  const { data } = await api.post<{ id: string }>('/api/sessions/create', {
    name: 'Admin Assistant',
    surface: ADMIN_ASSISTANT_SURFACE,
  });
  return data.id;
}

/** The admin's current conversation, kept server-side so it follows them across pages and devices. */
async function fetchOrCreateCurrentSession(): Promise<string> {
  const { data } = await api.get<{ sessionId: string | null }>('/api/admin/assistant/session');
  return data.sessionId ?? createAdminAssistantSession();
}

export type AdminAssistantSession = {
  sessionId: string | null;
  /** Starts a fresh conversation, which becomes the current one on every device. */
  startNewConversation: () => void;
  isStartingNewConversation: boolean;
};

export function useAdminAssistantSession(enabled: boolean): AdminAssistantSession {
  const queryClient = useQueryClient();
  const current = useQuery({
    queryKey: ADMIN_ASSISTANT_SESSION_QUERY_KEY,
    queryFn: fetchOrCreateCurrentSession,
    enabled,
    // The fetch can create a session, so it does not run on every focus. It still goes stale after
    // an hour so a long-open panel picks up the fresh conversation the server hands out near expiry.
    staleTime: 60 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
  const newConversation = useMutation({
    mutationFn: createAdminAssistantSession,
    onSuccess: sessionId => queryClient.setQueryData(ADMIN_ASSISTANT_SESSION_QUERY_KEY, sessionId),
    onError: err => console.error('Failed to start a new Admin Assistant conversation:', err),
  });

  return {
    sessionId: current.data ?? null,
    startNewConversation: () => newConversation.mutate(),
    isStartingNewConversation: newConversation.isPending,
  };
}
