import { type RefObject, useCallback, useSyncExternalStore } from 'react';
import { scaledPx } from '@client/app/utils/pxToRem';

/**
 * Whether a surface `designWidth` px wide (at 100% text size) fits between one edge of the anchor (the
 * right, unless `from` says otherwise) and the viewport's right edge. A breakpoint cannot answer this: breakpoints stay in px while the Text size setting
 * scales both the anchor and the surface.
 */
export function useHasRoomBeside(
  anchorRef: RefObject<HTMLElement | null>,
  designWidth: number,
  from: 'left' | 'right' = 'right'
): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const observer = new ResizeObserver(onChange);
      // The root element follows the viewport, the anchor follows the text size.
      observer.observe(document.documentElement);
      if (anchorRef.current) observer.observe(anchorRef.current);
      return () => observer.disconnect();
    },
    [anchorRef]
  );
  // Also re-read on every render, which catches an anchor that moved without resizing (a sliding drawer).
  const hasRoom = () => {
    const anchor = anchorRef.current;
    return !anchor || anchor.getBoundingClientRect()[from] + scaledPx(designWidth) <= window.innerWidth;
  };
  return useSyncExternalStore(subscribe, hasRoom, () => true);
}
