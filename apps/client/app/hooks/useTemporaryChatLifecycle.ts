import { useEffect } from 'react';
import { useLocation } from '@tanstack/react-router';
import useDataLakeMode from '@client/app/hooks/useDataLakeMode';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';

/**
 * Whether the next new chat can still be made temporary: only on /new, outside a project and Data Lake
 * mode. A project chat is shared context (the server drops the project from a temporary session anyway),
 * and a Data Lake send creates its session through useCreateDataLakeSession, which makes an ordinary notebook.
 */
export function useTemporaryChatAvailable(): boolean {
  const location = useLocation();
  const search = location.search as { projectId?: string } | undefined;
  const dataLakeOn = useDataLakeMode(s => s.enabled);
  return location.pathname === '/new' && !search?.projectId && !dataLakeOn;
}

/**
 * Turns the choice off whenever it stops applying (leaving /new, a project, Data Lake mode) or the layout
 * unmounts, so the next new chat starts as an ordinary notebook. A choice that useSendMessage restored after
 * a failed creating send survives its return to /new. Mounted once, in NotebookLayout: TemporaryChatToggle
 * is rendered in more than one header, so no single copy of it can own this.
 */
export function useTemporaryChatLifecycle(): void {
  const available = useTemporaryChatAvailable();

  useEffect(() => {
    const state = useTemporaryChat.getState();
    if (!available) state.reset();
    else if (state.restored) state.clearRestored();
  }, [available]);

  useEffect(() => () => useTemporaryChat.getState().reset(), []);
}
