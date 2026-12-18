import { useCallback, useEffect, useRef, useState } from 'react';

export interface TemporaryChatLeave {
  /** The chat just left, while its Undo toast is open. */
  toast: { id: string } | null;
  /** The toast closed by itself, by Esc or by a newer toast: the chat is deleted. */
  close: () => void;
  /** Keeps the chat and reopens it. */
  undo: () => void;
}

/**
 * Watches which conversation is open and, when a temporary chat stops being the open one, asks main
 * to hide it and raises the Undo toast. Main keeps the file until `close`, or until a second
 * temporary chat is left, so Undo can still bring it back.
 *
 * `temporary` must describe the conversation `activeId` names, not whichever one is still loaded
 * from before a switch.
 */
export function useTemporaryChatLeave(
  activeId: string | null,
  temporary: boolean,
  reopen: (id: string) => void
): TemporaryChatLeave {
  const [toast, setToast] = useState<{ id: string } | null>(null);
  const pending = useRef<string | null>(null);
  const known = useRef(new Set<string>());
  const shown = useRef<string | null>(null);

  const commit = useCallback((id: string) => {
    void window.b4m.chat.commitTemporaryDeletion(id).catch((error: unknown) => {
      console.warn('Could not delete a temporary chat', error);
    });
  }, []);

  const leave = useCallback(
    async (id: string) => {
      const left = await window.b4m.chat.leaveTemporarySession(id).catch(() => false);
      if (!left) return;
      const earlier = pending.current;
      if (earlier) commit(earlier);
      pending.current = id;
      setToast({ id });
    },
    [commit]
  );

  useEffect(() => {
    if (activeId && temporary) known.current.add(activeId);
    const previous = shown.current;
    shown.current = activeId;
    if (previous && previous !== activeId && known.current.delete(previous)) void leave(previous);
  }, [activeId, temporary, leave]);

  const close = useCallback(() => {
    const id = pending.current;
    pending.current = null;
    setToast(null);
    if (id) commit(id);
  }, [commit]);

  const undo = useCallback(() => {
    const id = pending.current;
    if (!id) return;
    pending.current = null;
    setToast(null);
    void window.b4m.chat
      .undoTemporaryLeave(id)
      .then(kept => {
        if (!kept) return;
        known.current.add(id);
        reopen(id);
      })
      .catch((error: unknown) => console.warn('Could not restore a temporary chat', error));
  }, [reopen]);

  // Closing the window with the toast open deletes the chat now; main does the same on quit.
  useEffect(() => {
    const flush = () => {
      const id = pending.current;
      pending.current = null;
      if (id) commit(id);
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [commit]);

  return { toast, close, undo };
}
