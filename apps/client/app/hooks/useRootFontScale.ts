import { useSyncExternalStore } from 'react';
import { scaledPx } from '@client/app/utils/pxToRem';

const subscribe = (onChange: () => void) => {
  // applyTextSize changes the root element's inline font-size.
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  return () => observer.disconnect();
};

/**
 * On-screen px per design px (1.5 at 150% text), re-rendering when the Text size changes. For sizes
 * that must be numbers, such as chart props; anything that takes CSS should use rem instead.
 */
export function useRootFontScale(): number {
  return useSyncExternalStore(
    subscribe,
    () => scaledPx(1),
    () => 1
  );
}
