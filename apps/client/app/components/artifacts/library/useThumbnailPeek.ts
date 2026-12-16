import { useCallback, useEffect, useRef, useState } from 'react';

/** How long a thumbnail is hovered before its peek card opens. */
export const PEEK_HOVER_DELAY_MS = 250;

export type PeekState = {
  /** The row the card shows. */
  key: string;
  /** The thumbnail the card zooms out of and sits beside. */
  anchor: HTMLElement;
  /** Opened with Space: survives the mouse leaving, and follows the arrow keys. */
  pinned: boolean;
} | null;

/**
 * The list's thumbnail peek: one card at a time, opened by a 250ms hover (closed again on mouse
 * leave) or pinned with Space on a focused row (closed with Space or Escape).
 */
export function useThumbnailPeek() {
  const [peek, setPeek] = useState<PeekState>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearTimer = () => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
  };

  const hoverStart = useCallback((key: string, anchor: HTMLElement) => {
    clearTimer();
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setPeek(current => (current?.pinned ? current : { key, anchor, pinned: false }));
    }, PEEK_HOVER_DELAY_MS);
  }, []);

  const hoverEnd = useCallback((key: string) => {
    clearTimer();
    setPeek(current => (current && !current.pinned && current.key === key ? null : current));
  }, []);

  /** Space on a focused row: pins this row's card, or closes it when it is already pinned. */
  const togglePin = useCallback((key: string, anchor: HTMLElement) => {
    clearTimer();
    setPeek(current => (current?.pinned && current.key === key ? null : { key, anchor, pinned: true }));
  }, []);

  /** Focus moved to another row: a pinned card moves with it. */
  const follow = useCallback((key: string, anchor: HTMLElement) => {
    setPeek(current => (current?.pinned ? { key, anchor, pinned: true } : current));
  }, []);

  const isOpen = peek !== null;
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPeek(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen]);

  useEffect(() => clearTimer, []);

  return { peek, hoverStart, hoverEnd, togglePin, follow };
}

export type ThumbnailPeek = ReturnType<typeof useThumbnailPeek>;
