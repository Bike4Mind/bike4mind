import { useEffect } from 'react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { TEMPORARY_SESSION_IDLE_HOURS } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { consumeKeepOnNextPageHide } from '@client/app/utils/reloadKeepingTemporaryChat';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { isUserTemporaryChat } from '@client/app/components/Session/TemporaryChatPill';
import { isOptimisticId } from '@client/app/utils/llm';

const NOTEBOOK_PATH = /^\/notebooks\/([^/?#]+)/;

// Module scope, not a ref: it must outlive a remount of the layout, see the unmount effect below.
let openTemporaryChatId: string | null = null;
let pendingUnmountClose: ReturnType<typeof setTimeout> | null = null;

// Well inside the server's idle rule, so a tab left open on the chat keeps it.
const KEEP_ALIVE_MS = (TEMPORARY_SESSION_IDLE_HOURS / 4) * 3_600_000;

/** The notebook a path opens, or null on any other page. */
export function notebookIdFromPath(pathname: string): string | null {
  return NOTEBOOK_PATH.exec(pathname)?.[1] ?? null;
}

/**
 * Sends DELETE for the session as a keepalive fetch, so it still lands when the tab is closing, and
 * drops the session from the query cache so going back to its link reads the server's 404. The
 * server soft-deletes it at once and the temporary-session cleanup job erases it (see
 * b4m-core/common/src/sessionRetention.ts). A keepalive fetch cannot run the 401 refresh; a close
 * that fails is caught by that job's idle rule instead.
 */
export function closeTemporaryChat(sessionId: string, queryClient?: QueryClient): void {
  queryClient?.removeQueries({ queryKey: ['sessions', sessionId], exact: true });
  queryClient?.removeQueries({ queryKey: ['quests', 'session', sessionId] });
  const token = useAccessToken.getState().accessToken;
  try {
    void fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      keepalive: true,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    }).catch(() => {});
  } catch {
    // A browser that rejects keepalive outright; the cleanup job's idle rule erases the chat.
  }
}

/**
 * Deletes a user's temporary chat as soon as it is closed: when the route moves off it (another chat,
 * a new chat, any other page), when the tab is closed or reloaded, and when the notebook layout goes
 * away. The admin assistant's temporary sessions are not opened here and keep their own retention.
 * Mounted once, in NotebookLayout.
 */
export function useCloseTemporaryChat(): void {
  const { currentSession } = useSessions();
  const { pathname } = useLocation();
  const routeSessionId = notebookIdFromPath(pathname);
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  // Leaving the chat's route closes it. Runs before the effect below records a new one.
  useEffect(() => {
    const open = openTemporaryChatId;
    if (open && open !== routeSessionId) {
      openTemporaryChatId = null;
      closeTemporaryChat(open, queryClient);
    }
  }, [routeSessionId, queryClient]);

  // Recorded only once the loaded session is the one on the route, so a stale session left over
  // from the previous route is never mistaken for the open one. The client-only optimistic id is
  // skipped: the server never has it, and the first send swaps it for the real id.
  const openId =
    currentSession &&
    currentSession.id === routeSessionId &&
    !isOptimisticId(currentSession.id) &&
    isUserTemporaryChat(currentSession)
      ? currentSession.id
      : null;
  useEffect(() => {
    if (openId) openTemporaryChatId = openId;
  }, [openId]);

  // Bumps the chat's updatedAt; a 404 means it is already gone, so leave for a new chat.
  useEffect(() => {
    if (!openId) return;
    const timer = setInterval(() => {
      api.put(`/api/sessions/${encodeURIComponent(openId)}`, {}).catch((error: { response?: { status?: number } }) => {
        if (error?.response?.status !== 404 || openTemporaryChatId !== openId) return;
        openTemporaryChatId = null;
        void navigate({ to: '/new' });
      });
    }, KEEP_ALIVE_MS);
    return () => clearInterval(timer);
  }, [openId, navigate]);

  useEffect(() => {
    const closeOnPageHide = (event: PageTransitionEvent) => {
      // A page kept in the back/forward cache may be shown again, chat and all.
      if (event.persisted) return;
      if (consumeKeepOnNextPageHide()) return;
      const open = openTemporaryChatId;
      if (!open) return;
      openTemporaryChatId = null;
      closeTemporaryChat(open);
    };
    window.addEventListener('pagehide', closeOnPageHide);
    return () => window.removeEventListener('pagehide', closeOnPageHide);
  }, []);

  // Deferred a tick so a remount (React's dev double-mount) cancels it instead of deleting a chat
  // that is still open.
  useEffect(() => {
    if (pendingUnmountClose) {
      clearTimeout(pendingUnmountClose);
      pendingUnmountClose = null;
    }
    return () => {
      pendingUnmountClose = setTimeout(() => {
        pendingUnmountClose = null;
        const open = openTemporaryChatId;
        if (!open) return;
        openTemporaryChatId = null;
        closeTemporaryChat(open, queryClient);
      }, 0);
    };
  }, [queryClient]);
}

/** Test seam: forget the open chat between tests. */
export function resetCloseTemporaryChatForTests(): void {
  openTemporaryChatId = null;
  consumeKeepOnNextPageHide();
  if (pendingUnmountClose) clearTimeout(pendingUnmountClose);
  pendingUnmountClose = null;
}
