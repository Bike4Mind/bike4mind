// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import handler from '../widget';

// Capture the exact loader JS the route serves, then execute it in jsdom so we
// assert real DOM behavior (the substring tests in widget.test.ts cover the
// served source; this covers what it actually does once run).
function servedLoaderJs(): string {
  let body = '';
  const res = {
    setHeader: () => {},
    status() {
      return res;
    },
    send(payload: string) {
      body = payload ?? '';
      return res;
    },
    end() {
      return res;
    },
  } as unknown as NextApiResponse;
  handler({ method: 'GET', headers: {} } as unknown as NextApiRequest, res);
  return body;
}

const ORIGIN = 'https://app.example.com';
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function stylesText(): string[] {
  return Array.from(document.head.querySelectorAll('style')).map(s => s.textContent || '');
}

describe('embed loader (executed in jsdom) - launcher theming', () => {
  const loader = servedLoaderJs();

  beforeEach(() => {
    // document.currentScript is null under `new Function`, so the loader takes
    // its querySelector fallback - append a matching tag for it to find. Reset
    // the mount guard + DOM each case or the loader's dedupe guard no-ops.
    // @ts-expect-error test-only reset of the loader's dedupe flag
    delete window.__b4mEmbedMounted;
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    const script = document.createElement('script');
    script.setAttribute('data-key', 'b4m_live_x');
    script.setAttribute('src', ORIGIN + '/api/embed/widget');
    document.head.appendChild(script);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function runLoader(): void {
    new Function(loader)();
  }

  it('themes the launch button and accessible label from fetched branding', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ primaryColor: '#aa00ff', displayName: 'Acme Support' }),
      })
    );
    runLoader();
    await flush();

    const launch = document.getElementById('b4m-embed-launch');
    expect(launch).not.toBeNull();
    expect(launch?.getAttribute('aria-label')).toBe('Acme Support');
    expect(launch?.getAttribute('title')).toBe('Acme Support');
    // An override <style> carries the themed background, and the default style
    // (with #1a1a2e) is left intact - theming is additive.
    expect(stylesText().some(t => t.includes('background:#aa00ff'))).toBe(true);
    expect(stylesText().some(t => t.includes('#1a1a2e'))).toBe(true);
  });

  it('leaves the default bubble intact when the branding fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));
    runLoader();
    await flush();

    const launch = document.getElementById('b4m-embed-launch');
    expect(launch).not.toBeNull();
    expect(launch?.getAttribute('aria-label')).toBeNull();
    expect(stylesText().some(t => t.includes('#aa00ff'))).toBe(false);
    expect(stylesText().some(t => t.includes('#1a1a2e'))).toBe(true);
  });

  it('rejects a non-hex color at the sink but still applies the display name', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ primaryColor: 'red;}body{background:url(//evil.example)', displayName: 'Acme' }),
      })
    );
    runLoader();
    await flush();

    expect(stylesText().some(t => t.includes('evil.example') || t.includes('body{background'))).toBe(false);
    expect(document.getElementById('b4m-embed-launch')?.getAttribute('aria-label')).toBe('Acme');
  });
});

describe('embed loader (executed in jsdom) - page context', () => {
  const loader = servedLoaderJs();
  type B4MChat = {
    setContext: (c: unknown) => void;
    setSession: (t: unknown) => void;
    open: () => void;
    close: () => void;
  };
  const api = () => (window as unknown as { B4MChat: B4MChat }).B4MChat;

  beforeEach(() => {
    // @ts-expect-error test-only reset of the loader's dedupe flag
    delete window.__b4mEmbedMounted;
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    document.title = 'Doc Title';
    const script = document.createElement('script');
    script.setAttribute('data-key', 'b4m_live_x');
    script.setAttribute('src', ORIGIN + '/api/embed/widget');
    document.head.appendChild(script);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    new Function(loader)();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function addJsonLd(raw: string): void {
    const s = document.createElement('script');
    s.type = 'application/ld+json';
    s.textContent = raw;
    document.head.appendChild(s);
  }

  /** Open the panel, spy on the frame's postMessage and fire its load event. */
  function openAndLoad() {
    api().open();
    const frame = document.getElementById('b4m-embed-frame') as HTMLIFrameElement;
    const spy = vi.spyOn(frame.contentWindow as Window, 'postMessage').mockImplementation(() => {});
    frame.dispatchEvent(new Event('load'));
    return spy;
  }

  it('open() and close() toggle the panel and aria-expanded without a click', () => {
    const panel = document.getElementById('b4m-embed-panel')!;
    const launch = document.getElementById('b4m-embed-launch')!;
    api().open();
    expect(panel.className).toBe('b4m-open');
    expect(launch.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById('b4m-embed-frame')).not.toBeNull();
    api().close();
    expect(panel.className).toBe('');
    expect(launch.getAttribute('aria-expanded')).toBe('false');
  });

  it('sends URL + title only when the page has no JSON-LD, to the exact app origin', () => {
    const spy = openAndLoad();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      { type: 'b4m:page-context', context: { url: location.href, title: 'Doc Title', text: undefined } },
      ORIGIN
    );
    expect(spy.mock.calls.every(c => c[1] !== '*')).toBe(true);
  });

  it.each([
    ['a plain object', { '@type': 'NewsArticle', headline: 'H1', articleBody: 'Body one' }],
    ['an array', [{ '@type': 'WebSite' }, { '@type': 'Article', headline: 'H1', articleBody: 'Body one' }]],
    ['a @graph', { '@graph': [{ '@type': ['Thing', 'NewsArticle'], headline: 'H1', articleBody: 'Body one' }] }],
  ])('reads article JSON-LD from %s', (_label, ld) => {
    addJsonLd('{not json');
    addJsonLd(JSON.stringify(ld));
    const spy = openAndLoad();
    expect(spy.mock.calls[0][0]).toEqual({
      type: 'b4m:page-context',
      context: { url: location.href, title: 'H1', text: 'Body one' },
    });
  });

  it('sends no article text when the page lists more than one article', () => {
    addJsonLd(JSON.stringify({ '@type': 'NewsArticle', headline: 'One', articleBody: 'Body one' }));
    addJsonLd(JSON.stringify({ '@graph': [{ '@type': 'NewsArticle', headline: 'Two', articleBody: 'Body two' }] }));
    const spy = openAndLoad();
    expect(spy.mock.calls[0][0].context).toEqual({ url: location.href, title: 'Doc Title', text: undefined });
  });

  it('falls back to description when articleBody is absent', () => {
    addJsonLd(JSON.stringify({ '@type': 'NewsArticle', description: 'Short summary' }));
    const spy = openAndLoad();
    expect(spy.mock.calls[0][0].context).toEqual({ url: location.href, title: 'Doc Title', text: 'Short summary' });
  });

  it('setContext before open is sent on load; after open it is sent right away; null returns to the auto read', () => {
    addJsonLd(JSON.stringify({ '@type': 'NewsArticle', headline: 'Auto', articleBody: 'Auto body' }));
    api().setContext({ title: 'Host title', text: 'Host text' });
    const spy = openAndLoad();
    expect(spy.mock.calls[0][0].context).toEqual({ url: location.href, title: 'Host title', text: 'Host text' });

    api().setContext({ url: 'https://news.example.com/b', title: 'B', text: 'Second' });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][0].context).toEqual({ url: 'https://news.example.com/b', title: 'B', text: 'Second' });

    api().setContext(null);
    expect(spy.mock.calls[2][0].context).toEqual({ url: location.href, title: 'Auto', text: 'Auto body' });
  });

  it('never sends the query string or the URL fragment by default', () => {
    history.replaceState(null, '', location.pathname + '?token=q-secret#access_token=h-secret');
    try {
      const spy = openAndLoad();
      expect(spy.mock.calls[0][0].context.url).toBe(location.origin + location.pathname);
      expect(spy.mock.calls[0][0].context.url).not.toMatch(/secret/);
    } finally {
      history.replaceState(null, '', location.pathname);
    }
  });

  it('copies the host object, and ignores a non-object context', () => {
    const host = { title: 'First', text: 'One' };
    api().setContext(host);
    host.title = 'Changed';
    const spy = openAndLoad();
    expect(spy.mock.calls[0][0].context.title).toBe('First');

    api().setContext('not an object');
    expect(spy.mock.calls[1][0].context).toEqual({ url: location.href, title: 'Doc Title', text: undefined });
  });

  it('trims text, title and url to the caps and drops non-string fields', () => {
    api().setContext({
      url: 'https://x.example/' + 'u'.repeat(5000),
      title: 't'.repeat(1000),
      text: 'x'.repeat(30_000),
    });
    const spy = openAndLoad();
    const ctx = spy.mock.calls[0][0].context;
    expect(ctx.text).toHaveLength(20_000);
    expect(ctx.title).toHaveLength(300);
    expect(ctx.url).toHaveLength(2048);

    api().setContext({ title: 42, text: { evil: true } });
    expect(spy.mock.calls[1][0].context).toEqual({ url: location.href, title: 'Doc Title', text: undefined });
  });

  it('setSession sends the token on load and right away after, and null to sign out', () => {
    api().setSession('tok-1');
    const spy = openAndLoad();
    expect(spy).toHaveBeenCalledWith({ type: 'b4m:session', token: 'tok-1' }, ORIGIN);

    api().setSession('tok-2');
    expect(spy).toHaveBeenLastCalledWith({ type: 'b4m:session', token: 'tok-2' }, ORIGIN);
    api().setSession(null);
    expect(spy).toHaveBeenLastCalledWith({ type: 'b4m:session', token: null }, ORIGIN);
    api().setSession({ not: 'a token' });
    expect(spy).toHaveBeenLastCalledWith({ type: 'b4m:session', token: null }, ORIGIN);
    expect(spy.mock.calls.every(c => c[1] === ORIGIN)).toBe(true);
  });

  it('sends no session message when the host never called setSession', () => {
    const spy = openAndLoad();
    expect(spy.mock.calls.some(c => c[0].type === 'b4m:session')).toBe(false);
  });

  it('fires b4m:session-refresh only for that message from the frame on the app origin', () => {
    const spy = openAndLoad();
    spy.mockRestore();
    const frameWin = (document.getElementById('b4m-embed-frame') as HTMLIFrameElement).contentWindow as Window;
    const onExpired = vi.fn();
    window.addEventListener('b4m:session-refresh', onExpired);
    const msg = (data: unknown, origin: string, source: Window) =>
      window.dispatchEvent(new MessageEvent('message', { data, origin, source }));

    msg({ type: 'b4m:session-refresh' }, 'https://evil.example', frameWin);
    msg({ type: 'b4m:session-refresh' }, ORIGIN, window);
    msg({ type: 'other' }, ORIGIN, frameWin);
    expect(onExpired).not.toHaveBeenCalled();

    msg({ type: 'b4m:session-refresh' }, ORIGIN, frameWin);
    expect(onExpired).toHaveBeenCalledTimes(1);
    window.removeEventListener('b4m:session-refresh', onExpired);
  });

  /** Re-mount the loader with a data-sign-in-url, open the frame, and post a message from it. */
  function remountWithSignInUrl(url: string | null) {
    // @ts-expect-error test-only reset of the loader's dedupe flag
    delete window.__b4mEmbedMounted;
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    const script = document.createElement('script');
    script.setAttribute('data-key', 'b4m_live_x');
    script.setAttribute('src', ORIGIN + '/api/embed/widget');
    if (url !== null) script.setAttribute('data-sign-in-url', url);
    document.head.appendChild(script);
    new Function(loader)();
    api().open();
    const frameWin = (document.getElementById('b4m-embed-frame') as HTMLIFrameElement).contentWindow as Window;
    return (data: unknown, origin = ORIGIN, source: Window = frameWin) =>
      window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
  }

  it('re-fires a Sign in click from the frame as a cancelable b4m:sign-in event', () => {
    const fromFrame = remountWithSignInUrl(null);
    const seen: CustomEvent[] = [];
    const onSignIn = (e: Event) => seen.push(e as CustomEvent);
    window.addEventListener('b4m:sign-in', onSignIn);
    fromFrame({ type: 'b4m:sign-in' }, 'https://evil.example');
    fromFrame({ type: 'b4m:sign-in' }, ORIGIN, window);
    expect(seen).toHaveLength(0);
    fromFrame({ type: 'b4m:sign-in' });
    expect(seen).toHaveLength(1);
    expect(seen[0].detail).toEqual({ source: 'embed-chat' });
    expect(seen[0].cancelable).toBe(true);
    window.removeEventListener('b4m:sign-in', onSignIn);
  });

  it('goes to data-sign-in-url unless the host handles the event, and never to a non-http(s) URL', () => {
    const originalLocation = window.location;
    const assign = vi.fn();
    // jsdom's location.assign is non-configurable, so spyOn cannot wrap it (same as ClientOutdatedBanner.test.tsx).
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { href: originalLocation.href, origin: originalLocation.origin, assign },
    });
    try {
      let fromFrame = remountWithSignInUrl('/login?next=chat');
      const handled = (e: Event) => e.preventDefault();
      window.addEventListener('b4m:sign-in', handled);
      fromFrame({ type: 'b4m:sign-in' });
      expect(assign).not.toHaveBeenCalled();
      window.removeEventListener('b4m:sign-in', handled);

      fromFrame({ type: 'b4m:sign-in' });
      expect(assign).toHaveBeenCalledWith(new URL('/login?next=chat', originalLocation.href).href);

      for (const bad of [
        'javascript:alert(1)',
        'data:text/html,hi',
        'ftp://news.example.com/login',
        'http://other.example/login',
      ]) {
        assign.mockClear();
        fromFrame = remountWithSignInUrl(bad);
        fromFrame({ type: 'b4m:sign-in' });
        expect(assign).not.toHaveBeenCalled();
      }
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });
});
