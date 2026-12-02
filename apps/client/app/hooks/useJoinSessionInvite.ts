import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { getOrFetchSession } from '@client/app/hooks/data/sessions';
import { useSessionRouter } from '@client/app/hooks/useSessionRouter';
import { useSessionHomeHref } from '@client/app/hooks/useWorkspaceTargets';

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
