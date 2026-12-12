import { useEffect, useRef } from 'react';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { recordSessionActivity } from '@client/app/utils/sessionActivityCleanup';

/**
 * Decide whether to (re)invoke `changeSession` for the routed session id.
 *
 * Returns true only for a not-yet-loading session that differs from the one in
 * context AND hasn't already been attempted this mount. The `attemptedSessionId`
 * check is the safety net: `changeSession` only advances `contextSessionId` on
 * success, so a failed open (404, network blip, 5xx) would otherwise re-fire on
 * every render - the original 404 retry-loop bug. Exported for unit testing.
 */
export function shouldAttemptSessionOpen(
  currentSessionId: string | undefined,
  contextSessionId: string | null,
  isLoading: boolean,
  attemptedSessionId: string | null
): currentSessionId is string {
  // Type guard: a true result implies `currentSessionId` is a non-empty string,
  // which lets callers use it without a redundant null-check.
  return (
    !isLoading && !!currentSessionId && currentSessionId !== contextSessionId && currentSessionId !== attemptedSessionId
  );
}

/**
 * Keeps the sessions context on the notebook the route shows: opens the routed session when the context
 * holds another one, and clears the context when the route drops its session (e.g. "New notebook").
 */
export function useOpenRoutedSession(currentSessionId: string | undefined, isLoading: boolean) {
  const { changeSession, currentSessionId: contextSessionId, setCurrentSessionId, setCurrentSession } = useSessions();

  // Track previous session ID to detect explicit "clear session" transitions
  const previousSessionIdRef = useRef(currentSessionId);

  // Track the last session ID we asked changeSession to open. changeSession only
  // updates contextSessionId on success, so when an open fails (e.g. the session
  // is inaccessible and the API 404s) the `currentSessionId !== contextSessionId`
  // guard below stays true. Without this ref, the effect would re-invoke
  // changeSession - and re-hit the failing API - on every subsequent render.
  const attemptedSessionIdRef = useRef<string | null>(null);

  // Change the session if the currentSessionId changes
  useEffect(() => {
    // A routed session the context already holds (a first send adopts its new notebook) counts as opened, so a
    // later context switch away from it, e.g. resuming a tutorial elsewhere, is not pulled back here.
    if (currentSessionId && currentSessionId === contextSessionId) attemptedSessionIdRef.current = currentSessionId;

    // Only call changeSession if it's different from context, and we haven't
    // already attempted to open this exact session (prevents a retry loop when
    // the open fails and contextSessionId never advances).
    if (shouldAttemptSessionOpen(currentSessionId, contextSessionId, isLoading, attemptedSessionIdRef.current)) {
      attemptedSessionIdRef.current = currentSessionId;
      void changeSession(currentSessionId);

      // Record activity when opening a session
      recordSessionActivity(currentSessionId);
    }

    // When parent explicitly clears the session (e.g., "New notebook" on /opti),
    // also clear the sessions context so SessionBottom doesn't send messages
    // to the stale previous session.
    if (!currentSessionId && previousSessionIdRef.current) {
      setCurrentSessionId(null);
      setCurrentSession(null);
      // Allow re-attempting any session next time one is selected, including the
      // one we just left (re-opening it should re-run the open flow).
      attemptedSessionIdRef.current = null;
    }

    previousSessionIdRef.current = currentSessionId;
  }, [currentSessionId, contextSessionId, changeSession, isLoading, setCurrentSessionId, setCurrentSession]);
}
