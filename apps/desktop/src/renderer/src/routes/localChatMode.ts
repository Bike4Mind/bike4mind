import type { AuthState } from '@shared/auth';

// Outlives Home: opening Settings navigates away and unmounts it, and closing Settings must land
// back on the local session. A reload starts signed out again, as before.
let active = false;

export function isLocalChatActive(): boolean {
  return active;
}

export function setLocalChatActive(next: boolean): void {
  active = next;
}

/**
 * Whether the window is the shell (rail, sidebar, conversation) rather than the sign-in card:
 * signed in, mid re-auth, or a local session. Settings shows the rail on the same terms.
 */
export function showsShell(state: AuthState | null, localChat: boolean): boolean {
  return state?.status === 'signed-in' || !!state?.reauthRequired || localChat;
}
