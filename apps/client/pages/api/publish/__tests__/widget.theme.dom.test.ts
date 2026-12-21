// @vitest-environment jsdom
//
// EXECUTION coverage for the widget's Page theme control: it must stay hidden until the frame
// reports light + dark rules, remember the pick, and send it to the frame. The in-frame half is
// covered by packages/server-utils/src/services/publish/themeBridge.dom.test.ts.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import handler from '../widget';

const KEY = 'b4m-publish-theme';

/** Render the widget exactly as the route serves it. */
function widgetSource(): string {
  let body = '';
  const res = {
    setHeader: () => res,
    status: () => res,
    send: (b: string) => {
      body = b;
      return res;
    },
  } as never;
  handler({} as never, res);
  if (!body) throw new Error('widget handler produced no body');
  return body;
}

/** The bar's theme markup as renderBundleWrapper emits it (icons omitted), with no annotate root. */
function mountWrapper(): {
  frame: HTMLIFrameElement;
  wrap: HTMLElement;
  button: HTMLButtonElement;
  menu: HTMLElement;
  item: (mode: string) => HTMLButtonElement;
  post: ReturnType<typeof vi.fn>;
} {
  document.body.innerHTML = `<iframe></iframe>
<div class="b4m-bar"><input type="checkbox" id="b4m-more" class="b4m-bar-toggle"><span class="b4m-bar-r">
<span class="b4m-theme" hidden>
<button class="b4m-bar-theme" type="button" aria-label="Page theme" aria-haspopup="menu" aria-expanded="false" data-b4m-theme-mode="system"></button>
<span class="b4m-theme-menu" role="menu" aria-label="Page theme" hidden>
<button type="button" role="menuitemradio" aria-checked="false" tabindex="-1" data-b4m-theme="system">System</button>
<button type="button" role="menuitemradio" aria-checked="false" tabindex="-1" data-b4m-theme="light">Light</button>
<button type="button" role="menuitemradio" aria-checked="false" tabindex="-1" data-b4m-theme="dark">Dark</button>
</span></span></span></div>`;
  const frame = document.querySelector('iframe') as HTMLIFrameElement;
  const post = vi.fn();
  (frame.contentWindow as Window).postMessage = post as unknown as Window['postMessage'];
  const menu = document.querySelector('.b4m-theme-menu') as HTMLElement;
  return {
    frame,
    wrap: document.querySelector('.b4m-theme') as HTMLElement,
    button: document.querySelector('.b4m-bar-theme') as HTMLButtonElement,
    menu,
    item: mode => menu.querySelector(`[data-b4m-theme="${mode}"]`) as HTMLButtonElement,
    post,
  };
}

function fromFrame(frame: HTMLIFrameElement, data: unknown): void {
  window.dispatchEvent(new MessageEvent('message', { data, source: frame.contentWindow }));
}

describe('publish widget - Page theme', () => {
  const docListeners: Array<[string, EventListener]> = [];
  const winListeners: Array<[string, EventListener]> = [];
  const realDocumentAdd = document.addEventListener.bind(document);
  const realWindowAdd = window.addEventListener.bind(window);

  beforeEach(() => {
    window.localStorage.clear();
    document.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      docListeners.push([type, fn]);
      realDocumentAdd(type, fn, opts);
    }) as typeof document.addEventListener;
    window.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      winListeners.push([type, fn]);
      realWindowAdd(type, fn, opts);
    }) as typeof window.addEventListener;
  });

  afterEach(() => {
    docListeners.splice(0).forEach(([type, fn]) => document.removeEventListener(type, fn));
    winListeners.splice(0).forEach(([type, fn]) => window.removeEventListener(type, fn));
    document.addEventListener = realDocumentAdd as typeof document.addEventListener;
    window.addEventListener = realWindowAdd as typeof window.addEventListener;
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('stays hidden for a one-theme artifact and still sends the scheme', () => {
    const { frame, wrap, post } = mountWrapper();
    eval(widgetSource());

    fromFrame(frame, { b4m: 'theme-ready', adaptive: false });

    expect(wrap.hidden).toBe(true);
    expect(post).toHaveBeenCalledWith({ b4m: 'theme', scheme: 'system' }, '*');
  });

  it('shows the control once the frame reports light + dark rules', () => {
    const { frame, wrap } = mountWrapper();
    eval(widgetSource());
    expect(wrap.hidden).toBe(true);

    fromFrame(frame, { b4m: 'theme-ready', adaptive: true });

    expect(wrap.hidden).toBe(false);
  });

  it('ignores a ready message from a window other than the frame', () => {
    const { wrap } = mountWrapper();
    eval(widgetSource());

    window.dispatchEvent(new MessageEvent('message', { data: { b4m: 'theme-ready', adaptive: true }, source: window }));

    expect(wrap.hidden).toBe(true);
  });

  it('opens on click with the current pick checked and focused', () => {
    const { frame, button, menu, item } = mountWrapper();
    eval(widgetSource());
    fromFrame(frame, { b4m: 'theme-ready', adaptive: true });

    button.click();

    expect(menu.hidden).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(item('system').getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(item('system'));
  });

  it('sends and remembers a pick, then closes and refocuses the button', () => {
    const { frame, button, menu, item, post } = mountWrapper();
    eval(widgetSource());
    fromFrame(frame, { b4m: 'theme-ready', adaptive: true });
    button.click();

    item('light').click();

    expect(post).toHaveBeenLastCalledWith({ b4m: 'theme', scheme: 'light' }, '*');
    expect(window.localStorage.getItem(KEY)).toBe('light');
    expect(button.getAttribute('data-b4m-theme-mode')).toBe('light');
    expect(item('light').getAttribute('aria-checked')).toBe('true');
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it('clears the stored pick on System', () => {
    window.localStorage.setItem(KEY, 'dark');
    const { frame, button, item } = mountWrapper();
    eval(widgetSource());
    fromFrame(frame, { b4m: 'theme-ready', adaptive: true });
    button.click();

    item('system').click();

    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it('restores a stored pick and re-sends it on every ready (reloads, sub-pages)', () => {
    window.localStorage.setItem(KEY, 'dark');
    const { frame, button, post } = mountWrapper();
    eval(widgetSource());

    expect(button.getAttribute('data-b4m-theme-mode')).toBe('dark');
    fromFrame(frame, { b4m: 'theme-ready', adaptive: true });
    fromFrame(frame, { b4m: 'theme-ready', adaptive: true });

    // Once on start (the frame may already be listening), then once per ready.
    expect(post).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenLastCalledWith({ b4m: 'theme', scheme: 'dark' }, '*');
  });

  it('sends the pick on start and shows the control from the reply when the frame loaded first', () => {
    window.localStorage.setItem(KEY, 'light');
    const { frame, wrap, post } = mountWrapper();

    eval(widgetSource());
    expect(post).toHaveBeenCalledWith({ b4m: 'theme', scheme: 'light' }, '*');

    // The frame's own 'theme-ready' went out before this script existed; its reply arrives instead.
    fromFrame(frame, { b4m: 'theme-state', adaptive: true });

    expect(wrap.hidden).toBe(false);
    expect(post).toHaveBeenCalledTimes(1); // a reply never triggers another send
  });

  it('moves with the arrow keys and closes on Escape', () => {
    const { frame, button, menu, item } = mountWrapper();
    eval(widgetSource());
    fromFrame(frame, { b4m: 'theme-ready', adaptive: true });
    button.click();

    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('light'));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(document.activeElement).toBe(item('dark'));

    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it('closes on a click outside and closes the phones-only More actions menu when opening', () => {
    const { frame, button, menu } = mountWrapper();
    const more = document.getElementById('b4m-more') as HTMLInputElement;
    more.checked = true;
    eval(widgetSource());
    fromFrame(frame, { b4m: 'theme-ready', adaptive: true });

    button.click();
    expect(more.checked).toBe(false);

    document.body.click();
    expect(menu.hidden).toBe(true);
  });
});
