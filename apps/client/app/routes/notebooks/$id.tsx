import { useNavigate, useParams } from '@tanstack/react-router';
import { updateSessionsQueryData, useGetSession } from '@client/app/hooks/data/sessions';
import { useQueryClient } from '@tanstack/react-query';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import { useEffect, useRef } from 'react';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { useMarkSessionViewed } from '@client/app/hooks/useUnreadProactiveMessages';
import useSessionLayout, { clearSessionScopedViewerState } from '@client/app/hooks/useSessionLayout';
import { isOptimisticId } from '@client/app/utils/llm';
import { useDeletingSessions } from '@client/app/hooks/data/deletingSessions';
import { forgetNotebookFiles } from '@client/app/hooks/data/forgetNotebookFiles';

const NotebookPage = () => {
  const { id } = useParams({ strict: false });
  const session = useGetSession(id ?? null);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pendingOptimisticId = useSessionLayout(s => s.pendingOptimisticId);
  const isBeingDeleted = useDeletingSessions(s => !!id && s.ids.has(id));

  // Redirect at most once per mount. The effect fires a toast, and it can run on
  // the error-commit render (twice under dev StrictMode); without this guard the
  // user could see a duplicate "not found" toast before the route unmounts.
  const hasRedirectedRef = useRef(false);

  // Depend on the primitive query fields we actually read rather than the whole
  // `session` object - React Query's result identity isn't a hard guarantee
  // across versions/structural-sharing edge cases, and we don't want a new
  // reference to re-run a toast-firing effect.
  const { isLoading, isError, data, error } = session;

  useEffect(() => {
    // Skip the not-found redirect during the optimistic->real session transition.
    // SessionContainer's session.created handler removes ['sessions', tmpId] from the
    // cache as part of the tmpId->realId migration; until its `await navigate(...)`
    // commits the realId URL, this effect would see `session.data === undefined` and
    // race the migration with a redirect to /new, stranding the assistant response.
    if (pendingOptimisticId || (id && isOptimisticId(id))) return;
    if (hasRedirectedRef.current) return;
    // The delete flow navigates itself. Releasing the id re-runs this effect.
    if (isBeingDeleted) return;

    // The backend returns 404 both when a session doesn't exist and when the
    // current user lacks read access (it can't reveal which, by design). Either
    // way the session isn't openable, so bounce to a new notebook instead of
    // stranding the user on a dead page - which also stops SessionContainer from
    // re-attempting (and re-fetching) the inaccessible session on every render.
    const isNotFound = isAxiosError(error) && error.response?.status === 404;
    if (isNotFound) {
      hasRedirectedRef.current = true;
      // A failed refetch keeps the earlier data: the notebook was open and is now deleted or unshared.
      if (data) {
        toast.error('This notebook is no longer available.');
        updateSessionsQueryData(queryClient, 'delete', data);
        // Removed only after leaving, so the observers on this page do not refetch it.
        void Promise.resolve(navigate({ to: '/new' })).then(() => {
          queryClient.removeQueries({ queryKey: ['sessions', data.id], exact: true });
          forgetNotebookFiles(queryClient, data.id);
          // Leaving unmounts the file viewer before it can drop its own preview.
          clearSessionScopedViewerState();
        });
        return;
      }
      toast.error('Notebook not found, or you do not have access to it.');
      navigate({ to: '/new' });
      return;
    }

    // If the session loaded but is not found, navigate to the new notebook page
    if (!isLoading && !isError && !data) {
      hasRedirectedRef.current = true;
      navigate({ to: '/new' });
    }
  }, [isLoading, isError, data, error, navigate, pendingOptimisticId, id, queryClient, isBeingDeleted]);

  useDocumentTitle(session?.data?.name, ' | Notebook');

  // Mark session as viewed when user opens it (clears unread proactive message badge)
  useMarkSessionViewed(id);

  // The chat itself is the notebook shell's (shell.tsx), shared with /new.
  return null;
};

export default NotebookPage;
