import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useAcceptDocument } from '@client/app/hooks/data/invites';
import { getOrFetchSession } from '@client/app/hooks/data/sessions';
import { useSessionRouter } from '@client/app/hooks/useSessionRouter';
import { useSessionHomeHref } from '@client/app/hooks/useWorkspaceTargets';
import { markSessionJoined } from '@client/app/utils/joinedSession';

const NOTEBOOK_ROUTE = '/notebooks/';

/**
 * Opens a notebook where it lives; if it cannot be read yet, the notebook route still shows it.
 * A workspace page that is already open does not re-read its address, so the notebook is also
 * handed to it the way a side list does (useSessionRouter).
 */
export function useOpenSessionHome(): (sessionId: string) => Promise<void> {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const sessionHomeHref = useSessionHomeHref();
  const requestSession = useSessionRouter(s => s.requestSession);
  return async (sessionId: string) => {
    try {
      const href = sessionHomeHref(await getOrFetchSession(queryClient, sessionId));
      if (!href.startsWith(NOTEBOOK_ROUTE)) requestSession(sessionId);
      await navigate({ href });
    } catch {
      await navigate({ to: '/notebooks/$id', params: { id: sessionId } });
    }
  };
}

/** Accepts an invite to a shared notebook and goes straight into it. */
export function useJoinSessionInvite(): { join: (inviteId: string) => Promise<void>; isPending: boolean } {
  const queryClient = useQueryClient();
  const openSessionHome = useOpenSessionHome();
  const accept = useAcceptDocument({ onSettled: () => undefined });
  const join = async (inviteId: string) => {
    let joined: Awaited<ReturnType<typeof accept.mutateAsync>>;
    try {
      joined = await accept.mutateAsync(inviteId);
    } catch {
      // useAcceptDocument has already said why.
      return;
    }
    if (!joined?.documentId) return;
    markSessionJoined(joined.documentId);
    void queryClient.invalidateQueries({ queryKey: ['sessions', 'shared'] });
    await openSessionHome(joined.documentId);
  };
  return { join, isPending: accept.isPending };
}
