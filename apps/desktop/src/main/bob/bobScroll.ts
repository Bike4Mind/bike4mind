import type { ScrollTarget } from '../chat/browser/pageScripts';
import { attempt, sleep } from './bobAbort';

export interface ScrollBounds {
  maxSteps: number;
  pauseMs: number;
}

/** Must match the description SCROLL_PAGE (chat/browser/pageScripts.ts) gives when nothing can move further down. */
const AT_END = /^Already at the bottom\b/;

/**
 * Scrolls down a page at a time, pausing so lazy content can load, until the end or `maxSteps`,
 * then back to the top for the screenshot. Returns how many steps moved the page.
 */
export async function scrollThrough(
  page: { scroll(target: ScrollTarget): Promise<string> },
  bounds: ScrollBounds,
  signal: AbortSignal
): Promise<number> {
  let steps = 0;
  while (steps < bounds.maxSteps) {
    const moved = await attempt(() => page.scroll({ direction: 'down', pages: 1 }), signal);
    if (moved === undefined || AT_END.test(moved)) break;
    steps += 1;
    await sleep(bounds.pauseMs, signal);
  }
  if (steps > 0) await attempt(() => page.scroll({ direction: 'top' }), signal);
  return steps;
}
