// @vitest-environment jsdom
//
// EXECUTION coverage for the in-frame Page theme bridge: the message contract and the media-query
// rewrite are the whole feature, and a bridge that silently does nothing leaves the viewer's pick
// ignored with no error anywhere.
// The package compiles for Node (lib ESNext); this suite runs under jsdom and needs the DOM types.
/// <reference lib="dom" />
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { THEME_BRIDGE_JS, buildThemeBridgeTag } from './themeBridge';

/** jsdom keeps one window for the file, so detach every listener a run adds (see printBridge.dom.test.ts). */
let added: Array<[EventTarget, string, EventListener]> = [];
const nativeWindowAdd = window.addEventListener.bind(window);

/** Run the REAL shipped bridge, exactly as it runs inside the sandboxed frame. */
function runBridge(): void {
  // eval, deliberately: a reimplementation of the guards would assert itself.
  eval(THEME_BRIDGE_JS);
}

function mountStyles(css: string, media?: string): HTMLStyleElement {
  const style = document.createElement('style');
  if (media) style.setAttribute('media', media);
  style.textContent = css;
  document.head.appendChild(style);
  return style;
}

function mediaRules(): string[] {
  const out: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    for (const rule of Array.from(sheet.cssRules)) {
      if ('media' in rule) out.push((rule as CSSMediaRule).media.mediaText);
    }
  }
  return out;
}

function fromParent(data: unknown): void {
  // Top-level jsdom, so window.parent === window: this IS a message from the parent.
  window.dispatchEvent(new MessageEvent('message', { data, source: window }));
}

describe('theme bridge (in-frame)', () => {
  let post: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    added = [];
    window.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      added.push([window, type, fn]);
      nativeWindowAdd(type, fn, opts);
    }) as typeof window.addEventListener;
    post = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    document.documentElement.style.colorScheme = '';
  });

  afterEach(() => {
    added.forEach(([target, type, fn]) => target.removeEventListener(type, fn));
    window.addEventListener = nativeWindowAdd as typeof window.addEventListener;
    vi.restoreAllMocks();
  });

  it('reports an artifact with prefers-color-scheme rules as adaptive', () => {
    mountStyles('body{color:#000}@media (prefers-color-scheme: dark){body{color:#fff}}');

    runBridge();

    expect(post).toHaveBeenCalledWith({ b4m: 'theme-ready', adaptive: true }, '*');
  });

  it('reports a one-theme artifact as not adaptive', () => {
    mountStyles('body{color:#000}@media (max-width: 600px){body{font-size:14px}}');

    runBridge();

    expect(post).toHaveBeenCalledWith({ b4m: 'theme-ready', adaptive: false }, '*');
  });

  it('forces the picked scheme and restores the author text on system', () => {
    mountStyles(
      '@media (prefers-color-scheme: dark){body{color:#fff}}@media (prefers-color-scheme: light){body{color:#000}}'
    );
    const authored = mediaRules();
    runBridge();

    // jsdom has no matchMedia, so the bridge reads the OS as light: the feature that should
    // match is rewritten to name light (true) and the other to name dark (false).
    fromParent({ b4m: 'theme', scheme: 'dark' });
    expect(mediaRules()).toEqual(['(prefers-color-scheme: light)', '(prefers-color-scheme: dark)']);
    expect(document.documentElement.style.colorScheme).toBe('dark');

    fromParent({ b4m: 'theme', scheme: 'light' });
    expect(mediaRules()).toEqual(['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)']);

    fromParent({ b4m: 'theme', scheme: 'system' });
    expect(mediaRules()).toEqual(authored);
    expect(document.documentElement.style.colorScheme).toBe('');
  });

  it('answers every theme message with the adaptive state', () => {
    mountStyles('@media (prefers-color-scheme: dark){body{color:#fff}}');
    runBridge();
    post.mockClear();

    fromParent({ b4m: 'theme', scheme: 'light' });

    expect(post).toHaveBeenCalledWith({ b4m: 'theme-state', adaptive: true }, '*');
  });

  it('keeps the rest of a compound query', () => {
    mountStyles('@media screen and (prefers-color-scheme: dark){body{color:#fff}}');
    runBridge();

    fromParent({ b4m: 'theme', scheme: 'dark' });

    expect(mediaRules()[0]).toBe('screen and (prefers-color-scheme: light)');
  });

  it('rewrites a style element media attribute too', () => {
    const style = mountStyles('body{color:#fff}', '(prefers-color-scheme: dark)');
    runBridge();
    expect(post).toHaveBeenCalledWith({ b4m: 'theme-ready', adaptive: true }, '*');

    fromParent({ b4m: 'theme', scheme: 'dark' });
    expect(style.getAttribute('media')).toBe('(prefers-color-scheme: light)');

    fromParent({ b4m: 'theme', scheme: 'system' });
    expect(style.getAttribute('media')).toBe('(prefers-color-scheme: dark)');
  });

  it('ignores a theme message from any window other than the parent', () => {
    mountStyles('@media (prefers-color-scheme: dark){body{color:#fff}}');
    runBridge();
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);

    window.dispatchEvent(
      new MessageEvent('message', { data: { b4m: 'theme', scheme: 'dark' }, source: frame.contentWindow })
    );

    expect(mediaRules()).toEqual(['(prefers-color-scheme: dark)']);
  });

  it('ignores an unknown scheme', () => {
    mountStyles('@media (prefers-color-scheme: dark){body{color:#fff}}');
    runBridge();

    fromParent({ b4m: 'theme', scheme: 'sepia' });

    expect(mediaRules()).toEqual(['(prefers-color-scheme: dark)']);
    expect(document.documentElement.style.colorScheme).toBe('');
  });

  it('ships as one script tag with no closing script inside the body', () => {
    const tag = buildThemeBridgeTag();
    expect(tag.startsWith('<script>')).toBe(true);
    expect(tag.slice('<script>'.length, -'</script>'.length)).not.toMatch(/<\/script/i);
  });
});
