import { useEffect, useRef } from 'react';
import Box from '@mui/joy/Box';
import { ROW_REM, ROW_WINDOW_STEP } from './rowWindow';

/** How far below the viewport rows are drawn ahead, so scrolling and Tab meet rows, not the space. */
const DRAW_AHEAD = '600px';

/**
 * Holds the height of the rows the window leaves out, so the scrollbar and what follows the list
 * stay put, and asks for enough rows to fill the viewport as it comes near.
 */
export function RowWindowSpacer({
  drawn,
  hidden,
  root,
  onGrow,
}: {
  drawn: number;
  hidden: number;
  /** The scrolling element; null uses the viewport. */
  root: Element | null;
  /** Called with the number of rows to draw. */
  onGrow: (limit: number) => void;
}) {
  const spacer = useRef<HTMLDivElement>(null);

  // Observed afresh after every growth, which reports a spacer that is still in reach at once.
  useEffect(() => {
    const target = spacer.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      entries => {
        const entry = entries.at(-1);
        if (!entry?.isIntersecting) return;
        const { top, height } = entry.boundingClientRect;
        const reach = (entry.rootBounds?.bottom ?? window.innerHeight) - top;
        // Straight to what the viewport shows: a jump down the list grows once, not a step at a time.
        const needed = height > 0 ? Math.ceil((reach / height) * hidden) : 0;
        onGrow(drawn + Math.max(needed, ROW_WINDOW_STEP));
      },
      { root, rootMargin: `0px 0px ${DRAW_AHEAD} 0px` }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [drawn, hidden, root, onGrow]);

  return (
    <Box
      ref={spacer}
      aria-hidden
      // Neither this nor what follows it may be the scroll anchor: a reader inside the space would be
      // carried down by every row drawn above it, and the footer held in view would load page after page.
      sx={{ height: `${hidden * ROW_REM}rem`, overflowAnchor: 'none', '& ~ *': { overflowAnchor: 'none' } }}
      data-testid="sidebar-row-window-spacer"
    />
  );
}
