import { useEffect, useRef, type RefObject } from 'react';

/**
 * Closes an anchored Joy Menu on a press outside it or on Escape. Without a Dropdown around it, a
 * controlled Menu does neither by itself once focus has left it. The anchor is left out: its own
 * click toggles the menu.
 */
export function useMenuDismiss(
  open: boolean,
  onClose: () => void,
  anchor: RefObject<HTMLElement | null>,
  menu: RefObject<HTMLElement | null>
) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || anchor.current?.contains(target) || menu.current?.contains(target)) return;
      close.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close.current();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, anchor, menu]);
}
