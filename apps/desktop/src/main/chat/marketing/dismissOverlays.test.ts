// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserPage } from '../tools/types';
import { dismissOverlays } from './dismissOverlays';

// The main process's tsconfig has no DOM types, so the page is set up and read through indirect eval.
const inPage = <T = unknown>(script: string): T => (0, eval)(script) as T;
const mount = (html: string) => inPage(`document.body.innerHTML = ${JSON.stringify(html)}`);
/** Counts clicks per button label, and optionally removes the dialog when a button is clicked. */
const trackClicks = (removeOn?: string) =>
  inPage(`
    window.__clicks = [];
    document.querySelectorAll('button').forEach(function (button) {
      button.addEventListener('click', function (event) {
        window.__clicks.push(button.getAttribute('aria-label') || button.textContent);
        if (button.type === 'submit' && button.form) event.preventDefault();
        if (${JSON.stringify(removeOn ?? null)} === (button.getAttribute('aria-label') || button.textContent)) {
          document.body.replaceChildren();
        }
      });
    });
  `);
const clicks = () => inPage<string[]>('window.__clicks');

type SnapshotAction = { ref: string; kind: 'click'; element: string; label: string };

/** A page whose evaluate runs the script against the jsdom document. */
function fakePage(actions: SnapshotAction[] = []) {
  const page = {
    snapshot: vi.fn(async () => ({
      url: 'http://localhost:4100/',
      title: '',
      text: '',
      truncated: false,
      model: { blocks: [], claims: [], actions },
    })),
    click: vi.fn(async () => ''),
    press: vi.fn(async () => undefined),
    settle: vi.fn(async () => undefined),
    evaluate: vi.fn(async (expression: string) => inPage(expression)),
  };
  return page as typeof page & BrowserPage;
}

describe('dismissOverlays', () => {
  beforeEach(() => {
    // jsdom has no layout, so give every element a box.
    inPage(`
      window.__rects = Element.prototype.getClientRects;
      Element.prototype.getClientRects = function () { return [{}]; };
    `);
  });
  afterEach(() => {
    inPage(`Element.prototype.getClientRects = window.__rects; document.body.innerHTML = '';`);
  });

  it('clicks the close control of a visible dialog and nothing that accepts', async () => {
    mount(
      '<div role="dialog" aria-label="Welcome"><h2>Welcome</h2><button>Accept</button><button aria-label="Close">x</button></div>'
    );
    trackClicks('Close');
    const page = fakePage();

    expect(await dismissOverlays(page)).toEqual({ remaining: [] });

    expect(clicks()).toEqual(['Close']);
    expect(page.press).not.toHaveBeenCalled();
  });

  it('presses Escape once and reports a dialog that only offers accept, confirm or delete controls', async () => {
    mount(
      '<div role="dialog" aria-label="Welcome"><button>Accept</button><button>Delete everything</button><button>Close account</button></div>'
    );
    trackClicks();
    const page = fakePage();

    expect(await dismissOverlays(page)).toEqual({ remaining: ['Welcome'] });

    expect(clicks()).toEqual([]);
    expect(page.press).toHaveBeenCalledOnce();
    expect(page.press).toHaveBeenCalledWith('Escape');
  });

  it('never clicks a close-labelled button that submits a form', async () => {
    mount('<div role="dialog" aria-label="Edit"><form><button type="submit">Close</button></form></div>');
    trackClicks();
    const page = fakePage();

    expect(await dismissOverlays(page)).toEqual({ remaining: ['Edit'] });

    expect(clicks()).toEqual([]);
  });

  it('does nothing to a page with no overlay', async () => {
    mount('<main><button>Close</button></main>');
    trackClicks();
    const page = fakePage();

    expect(await dismissOverlays(page)).toEqual({ remaining: [] });

    expect(clicks()).toEqual([]);
    expect(page.press).not.toHaveBeenCalled();
  });

  it('declines a consent banner through the snapshot before closing dialogs', async () => {
    mount('<main></main>');
    const page = fakePage([
      { ref: '1', kind: 'click', element: 'button', label: 'Accept all' },
      { ref: '2', kind: 'click', element: 'button', label: 'Reject all' },
    ]);

    await dismissOverlays(page);

    expect(page.click).toHaveBeenCalledOnce();
    expect(page.click).toHaveBeenCalledWith('2');
  });
});
