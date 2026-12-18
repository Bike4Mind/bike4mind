import { useEffect, useRef } from 'react';
import { useLocation } from '@tanstack/react-router';

/**
 * Scrolls to the element with id `anchor` once, when the URL hash names it and `ready` is true. The
 * router's own hash scroll runs before a tab's sections have their data, so the target would move.
 */
export function useScrollToHash(anchor: string, ready: boolean) {
  const hash = useLocation({ select: location => location.hash });
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !ready || hash !== anchor) return;
    done.current = true;
    document.getElementById(anchor)?.scrollIntoView({ block: 'start' });
  }, [anchor, hash, ready]);
}
