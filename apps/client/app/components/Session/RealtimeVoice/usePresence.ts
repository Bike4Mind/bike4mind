import { useLayoutEffect, useRef, useState } from 'react';

/**
 * Keeps an element mounted through its closing transition. `visible` turns true only after the
 * closed styles have been flushed, so the opening transition runs from them in the first frame.
 * `onChange` runs right before each flip, with the element already in the document.
 */
export function usePresence(shown: boolean, exitMs: number, onChange?: (shown: boolean) => void) {
  const [mounted, setMounted] = useState(shown);
  const [visible, setVisible] = useState(false);
  const onChangeRef = useRef(onChange);
  if (shown && !mounted) setMounted(true);

  useLayoutEffect(() => {
    onChangeRef.current = onChange;
  });

  useLayoutEffect(() => {
    if (!mounted) return;
    onChangeRef.current?.(shown);
    if (shown) {
      void document.body.offsetHeight;
      setVisible(true);
      return;
    }
    setVisible(false);
    const timer = setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(timer);
  }, [shown, mounted, exitMs]);

  return { mounted, visible };
}
