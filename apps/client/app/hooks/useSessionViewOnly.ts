import { canUpdateShareable } from '@bike4mind/common';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { useUser } from '@client/app/contexts/UserContext';

/**
 * True when the open notebook is someone else's and the viewer holds no update share on it,
 * so the server refuses their sends. Same rule as ChatCompletionInvoke (canUpdateShareable).
 * False while the session or user is still loading, and for a notebook not created yet.
 */
export function useSessionViewOnly(sessionId?: string | null): boolean {
  const { currentSession, currentSessionId } = useSessions();
  const currentUser = useUser(s => s.currentUser);
  const id = sessionId ?? currentSessionId;
  if (!currentSession || !currentUser || !id || currentSession.id !== id) return false;
  return !canUpdateShareable(currentSession, currentUser.id, currentUser.groups ?? []);
}
