import { useCallback, useEffect, useRef } from 'react';
import type { UIEvent } from 'react';
import { brand } from '@client/app/utils/themes/colors';

// Set on the sidebar shell, so it covers the host list and an overlay's own list alike: scroll
// events do not bubble, so the shell listens in the capture phase.

const THUMB_VAR = '--sidenav-scrollbar-thumb';
const SCROLLING_ATTR = 'data-scrolling';
/** How long the thumb stays after the last scroll event, in ms. */
export const SCROLLBAR_HIDE_DELAY_MS = 1000;

// Registered so the thumb can fade: scrollbar pseudo-elements take no transition of their own, and
// an unregistered custom property flips at once. Without it the thumb still shows and hides.
if (typeof CSS !== 'undefined' && 'registerProperty' in CSS) {
  try {
    CSS.registerProperty({ name: THUMB_VAR, syntax: '<color>', inherits: true, initialValue: 'transparent' });
  } catch {
    // Already registered (a hot reload re-runs this module).
  }
}

/** Marks `ref`'s element as scrolling for as long as scroll events keep coming from inside it. */
export const useAutoHideScrollbar = <T extends HTMLElement>() => {
  const ref = useRef<T>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // An attribute, not state, so scrolling re-renders nothing.
  const onScrollCapture = useCallback((event: UIEvent<T>) => {
    // React capture follows the component tree, so skip scrolls from portaled content.
    if (!ref.current?.contains(event.target as Node)) return;
    ref.current?.setAttribute(SCROLLING_ATTR, '');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => ref.current?.removeAttribute(SCROLLING_ATTR), SCROLLBAR_HIDE_DELAY_MS);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  return { ref, onScrollCapture };
};

/**
 * For the element `useAutoHideScrollbar` marks. `&&` outranks the thumb colour a list sets with
 * `utils/scrollbarStyles.ts`, while that file's later `:hover` rule still shows the thumb under the
 * pointer, so it can be grabbed.
 *
 * Hovering the sidebar itself deliberately shows nothing: the pointer rests there most of the time,
 * so the thumb would almost never hide.
 */
export const autoHideScrollbarSx = {
  [THUMB_VAR]: 'transparent',
  // Slow fade out, quick fade in.
  transition: `${THUMB_VAR} 0.4s ease`,
  [`&[${SCROLLING_ATTR}]`]: {
    [THUMB_VAR]: brand[800],
    transitionDuration: '0.1s',
  },
  '&& *::-webkit-scrollbar-thumb': {
    background: `var(${THUMB_VAR})`,
  },
  // Keeps the thumb off the header's divider: the list starts right under it, and its first row
  // (New chat) starts this far below.
  '&& *::-webkit-scrollbar-track': {
    marginTop: '12px',
  },
  // The gutter is 2px wider than `scrollbarStyles` sets, for the transparent border below
  // (`SIDENAV.railPadRight` in `kit/metrics.ts` counts on 6px).
  '&& *::-webkit-scrollbar': {
    width: { xs: '0px', sm: '6px' },
  },
  // A transparent right border keeps the thumb off the sidebar's edge. `&&&` so a `background`
  // shorthand in a `:hover` rule cannot reset the clip.
  '&&& *::-webkit-scrollbar-thumb': {
    borderRight: '2px solid transparent',
    backgroundClip: 'padding-box',
    borderRadius: '3px 5px 5px 3px',
  },
} as const;
