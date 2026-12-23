import { describe, expect, it, vi } from 'vitest';
import type { ScrollTarget } from '../chat/browser/pageScripts';
import { scrollThrough } from './bobScroll';

const signal = () => new AbortController().signal;

function scroller(pages: number) {
  let at = 0;
  return {
    scroll: vi.fn(async (target: ScrollTarget) => {
      if ('direction' in target && target.direction === 'top') {
        at = 0;
        return 'Scrolled to the top of the page.';
      }
      if (at >= pages) return 'Already at the bottom of the page; nothing moved.';
      at += 1;
      return 'Scrolled down 800px in the page.';
    }),
  };
}

describe('scrollThrough', () => {
  it('scrolls to the end, then back to the top', async () => {
    const page = scroller(3);
    expect(await scrollThrough(page, { maxSteps: 10, pauseMs: 0 }, signal())).toBe(3);
    expect(page.scroll).toHaveBeenLastCalledWith({ direction: 'top' });
  });

  it('stops at the step bound on an endless page', async () => {
    const page = scroller(Infinity);
    expect(await scrollThrough(page, { maxSteps: 4, pauseMs: 0 }, signal())).toBe(4);
    expect(page.scroll).toHaveBeenCalledTimes(5);
  });

  it('does nothing more on a page that does not scroll or fails to', async () => {
    const still = scroller(0);
    expect(await scrollThrough(still, { maxSteps: 4, pauseMs: 0 }, signal())).toBe(0);
    expect(still.scroll).toHaveBeenCalledTimes(1);

    const broken = { scroll: vi.fn(async () => Promise.reject(new Error('Nothing on this page scrolls'))) };
    expect(await scrollThrough(broken, { maxSteps: 4, pauseMs: 0 }, signal())).toBe(0);
    expect(broken.scroll).toHaveBeenCalledTimes(1);
  });

  it('stops when the capture is stopped', async () => {
    const controller = new AbortController();
    const page = { scroll: vi.fn(async () => (controller.abort(new Error('stopped')), 'Scrolled down 800px.')) };
    await expect(scrollThrough(page, { maxSteps: 4, pauseMs: 0 }, controller.signal)).rejects.toThrow('stopped');
  });
});
