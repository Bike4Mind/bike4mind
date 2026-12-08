// @vitest-environment jsdom
//
// EXECUTION coverage for the comment-overlay widget's CREDENTIAL path.
//
// widget.test.ts already drives the shipped script in jsdom, but it stubs `can-comment` to
// return `canComment` directly, so nothing ever exercised how the widget obtains a token -
// which is why #1811 went unnoticed: the widget read an access token out of localStorage,
// #1346 made that field permanently undefined, and no test could tell. These cover the
// acquisition itself, in the same shape as renderBundleLoaderShell.dom.test.ts.
//
// The other half of the bug was cost-shaped rather than correctness-shaped, so the traffic
// assertions below are load-bearing too: an anonymous reader of a public artifact must issue
// ZERO requests to /api/auth/refreshToken, which is rate-limited per IP.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ANNOTATION_ANCHOR_TEXT_MAX } from '@bike4mind/common';
import handler from '../widget';
import { ACCESS_TOKEN_STORAGE_KEY } from '@client/app/hooks/useAccessToken';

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

interface StubbedCall {
  url: string;
  init: RequestInit | undefined;
}

let calls: StubbedCall[] = [];

const REFRESH = '/api/auth/refreshToken';
const CAN_COMMENT = 'can-comment';

function res(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(''),
    headers: { get: () => null },
  } as unknown as Response;
}

/**
 * Route fetches by URL.
 *  - `gated`      401s the list until a credential is presented (the recoverable case)
 *  - `neverAdmits` 401s the list NO MATTER WHAT, which is the passphrase-gated artifact viewed
 *    by a non-owner: the proof is a cookie, so no Bearer can ever satisfy it. This is the shape
 *    that ran away, re-exchanging once per poll forever.
 *  - `cookieAdmits` 401s the list until the proof cookie rides along, which is the passphrase-
 *    gated artifact the viewer has ALREADY UNLOCKED - the configuration the escalation ladder
 *    exists to serve, and the one where a ladder that is re-climbed every poll runs away in the
 *    success case rather than the failure one.
 */
function stubFetch(opts: { signedIn: boolean; gated?: boolean; neverAdmits?: boolean; cookieAdmits?: boolean }) {
  const fetchStub = vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const authed = !!(init?.headers as Record<string, string> | undefined)?.Authorization;

    if (url.includes(REFRESH)) {
      return Promise.resolve(opts.signedIn ? res(200, { accessToken: 'fresh.token' }) : res(401, {}));
    }
    if (opts.neverAdmits && !url.includes(CAN_COMMENT)) {
      return Promise.resolve(res(401, { error: 'Passphrase required' }));
    }
    if (opts.cookieAdmits && !url.includes(CAN_COMMENT) && init?.credentials !== 'same-origin') {
      return Promise.resolve(res(401, { error: 'Passphrase required' }));
    }
    if (url.includes(CAN_COMMENT)) {
      return Promise.resolve(
        authed
          ? res(200, { commentPolicy: 'open', canComment: true })
          : res(200, { commentPolicy: 'open', canComment: false })
      );
    }
    // the annotations list
    if (opts.gated && !authed) return Promise.resolve(res(401, { error: 'Authentication required' }));
    return Promise.resolve(
      res(200, {
        commentPolicy: 'open',
        annotations: [{ id: 'c1', authorDisplayName: 'Ada', body: 'first', createdAt: new Date(0).toISOString() }],
      })
    );
  });
  vi.stubGlobal('fetch', fetchStub);
  return fetchStub;
}

function mountWidget(): void {
  document.body.innerHTML =
    '<div id="b4m-annotate-root" data-public-id="pub_1" data-comment-policy="open" data-title="T"></div><iframe></iframe>';
}

/** Run the widget and let its promise chain settle. */
async function runWidget(): Promise<void> {
  // eval, deliberately: executing the REAL shipped script is the whole point - a test that
  // reimplemented the credential logic would have passed straight through #1811.
  eval(widgetSource());
  await vi.advanceTimersByTimeAsync(0);
}

function refreshCalls(): StubbedCall[] {
  return calls.filter(c => c.url.includes(REFRESH));
}

function listCalls(): StubbedCall[] {
  return calls.filter(c => !c.url.includes(REFRESH) && !c.url.includes(CAN_COMMENT));
}

function canCommentCalls(): StubbedCall[] {
  return calls.filter(c => c.url.includes(CAN_COMMENT));
}

/** jsdom reports visibilityState 'visible', so this runs the handler's live branch. */
function refocusTab(): void {
  document.dispatchEvent(new Event('visibilitychange'));
}

function clickLauncher(): void {
  (document.getElementById('b4m-launch') as HTMLButtonElement).click();
}

/**
 * The widget registers a document-level visibilitychange listener at eval time, and jsdom keeps
 * ONE document for the whole file - mountWidget only resets document.body. Without detaching,
 * every widget eval'd by an earlier test is still listening, so dispatching the event runs all
 * of them and the request counts are the sum of every instance. Track what each run adds and
 * remove it afterwards.
 */
let addedDocListeners: Array<[string, EventListener]> = [];
const nativeAddEventListener = document.addEventListener.bind(document);

describe('publish comment widget - credential path', () => {
  beforeEach(() => {
    calls = [];
    addedDocListeners = [];
    document.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      addedDocListeners.push([type, fn]);
      nativeAddEventListener(type, fn, opts);
    }) as typeof document.addEventListener;
    vi.useFakeTimers();
    mountWidget();
  });

  afterEach(() => {
    addedDocListeners.forEach(([type, fn]) => document.removeEventListener(type, fn));
    document.addEventListener = nativeAddEventListener as typeof document.addEventListener;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('never reads a credential from localStorage', async () => {
    const getItem = vi.spyOn(window.localStorage, 'getItem');
    stubFetch({ signedIn: true });

    await runWidget();
    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);

    // The only read is the persisted session FLAG (sign-up CTA handling), never a token.
    expect(getItem.mock.calls.every(([key]) => key === ACCESS_TOKEN_STORAGE_KEY)).toBe(true);
    for (const call of calls) {
      const auth = (call.init?.headers as Record<string, string> | undefined)?.Authorization;
      if (auth) expect(auth).toBe('Bearer fresh.token');
    }
  });

  it('costs an anonymous reader of a public artifact ZERO auth requests', async () => {
    // The rate-limit protection: this is the overwhelmingly common path, and it must not
    // touch /api/auth/refreshToken at all when the panel is never opened.
    stubFetch({ signedIn: false });

    await runWidget();
    await vi.advanceTimersByTimeAsync(120000); // two poll cycles

    expect(refreshCalls()).toHaveLength(0);
    // The comment list still loads and renders anonymously.
    expect(document.getElementById('b4m-launch')?.textContent).toContain('1');
  });

  it('shows the composer to a signed-in viewer once the panel is opened', async () => {
    stubFetch({ signedIn: true });

    await runWidget();
    expect(refreshCalls()).toHaveLength(0); // still nothing before interaction

    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);

    expect(refreshCalls()).toHaveLength(1);
    expect(document.getElementById('b4m-ta')).not.toBeNull(); // composer textarea
    expect(document.getElementById('b4m-signin')).toBeNull(); // NOT "Sign in to comment"
  });

  it('still shows the sign-in prompt to a genuinely signed-out viewer', async () => {
    stubFetch({ signedIn: false });

    await runWidget();
    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);

    expect(document.getElementById('b4m-signin')).not.toBeNull();
    expect(document.getElementById('b4m-ta')).toBeNull();
  });

  it('makes existing comments on a gated artifact visible to an authorized reader', async () => {
    // The list 401s unauthenticated; the widget must discover that, obtain a credential and
    // retry, rather than swallowing it and rendering "No comments yet".
    stubFetch({ signedIn: true, gated: true });

    await runWidget();
    await vi.advanceTimersByTimeAsync(0);

    expect(refreshCalls()).toHaveLength(1);
    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById('b4m-list')?.textContent).toContain('first');
    expect(document.getElementById('b4m-list')?.textContent).not.toContain('No comments yet');
  });

  it('attempts the exchange only once for a signed-out viewer of a gated artifact', async () => {
    // The negative result is cached, so 60s polls cannot turn into a stream of exchanges.
    stubFetch({ signedIn: false, gated: true });

    await runWidget();
    await vi.advanceTimersByTimeAsync(180000); // three poll cycles

    expect(refreshCalls()).toHaveLength(1);
  });

  // REGRESSION GUARD. The retry was bounded within one authedFetch call but not across calls:
  // every poll started fresh, saw a token was held, took the force branch and minted a new one.
  // On a passphrase-gated artifact viewed by a non-owner - a 401 no Bearer can ever fix - that
  // was one exchange per poll cycle, indefinitely, against a 60/min per-IP limit. The earlier
  // traffic tests pinned the LOWER bound (zero when unused); this pins the upper one.
  it('stops re-exchanging once a fresh credential still cannot satisfy the gate', async () => {
    stubFetch({ signedIn: true, neverAdmits: true });

    await runWidget();
    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);
    const afterOpen = refreshCalls().length;

    await vi.advanceTimersByTimeAsync(10 * 60_000); // ten closed-panel poll cycles

    // Flat, not growing. Before the latch this was afterOpen + one per cycle.
    expect(refreshCalls()).toHaveLength(afterOpen);
  });

  it('escalates to sending credentials so a passphrase proof cookie can satisfy the gate', async () => {
    // The proof is an HttpOnly per-artifact cookie, so a request with credentials omitted can
    // never pass the gate however good its Bearer is. Escalation happens only after a 401, which
    // is what keeps the cacheable open-public path cookie-free.
    stubFetch({ signedIn: true, neverAdmits: true });

    await runWidget();
    await vi.advanceTimersByTimeAsync(0);

    const listCalls = calls.filter(c => !c.url.includes(REFRESH) && !c.url.includes(CAN_COMMENT));
    expect(listCalls[0]?.init?.credentials).toBe('omit'); // first attempt stays cookie-free
    expect(listCalls.some(c => c.init?.credentials === 'same-origin')).toBe(true);
  });

  // REGRESSION GUARD, the mirror of the one above. The latch only fired when the top of the
  // ladder FAILED, so when it SUCCEEDED nothing was remembered: every later request restarted at
  // stage 0, where a token is always held by then, and minted a fresh one. On a passphrase-gated
  // artifact the viewer has unlocked - where only the cookie stage ever gets in - that was again
  // one exchange per poll forever, plus 3x list amplification.
  it('settles on the stage that worked instead of re-climbing the ladder every poll', async () => {
    stubFetch({ signedIn: true, cookieAdmits: true });

    await runWidget();
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshCalls()).toHaveLength(1);
    expect(listCalls()).toHaveLength(3); // the ladder, climbed once: omit -> omit+Bearer -> cookie

    await vi.advanceTimersByTimeAsync(10 * 60_000); // ten closed-panel poll cycles

    // Flat, not growing: the exchange is not repeated, and each poll costs ONE list request
    // rather than re-walking all three.
    expect(refreshCalls()).toHaveLength(1);
    expect(listCalls()).toHaveLength(13);
    expect(
      listCalls()
        .slice(3)
        .every(c => c.init?.credentials === 'same-origin')
    ).toBe(true);
  });

  it('sends the proof cookie for a signed-out viewer who has unlocked the gate', async () => {
    // checkAccessGate admits on passphraseVerified ALONE, with no user - so escalation to the
    // cookie must not be conditional on having obtained a token, or the #1811 symptom (existing
    // comments invisible to a reader allowed to see them) survives on the passphrase rung for
    // every viewer without a session.
    stubFetch({ signedIn: false, cookieAdmits: true });

    await runWidget();
    await vi.advanceTimersByTimeAsync(0);

    expect(listCalls().some(c => c.init?.credentials === 'same-origin')).toBe(true);
    expect(document.getElementById('b4m-launch')?.textContent).toContain('1');
    expect(refreshCalls()).toHaveLength(1); // still exactly one attempt per page
  });

  it('keeps the open-public list request cookie-free, since it never 401s', async () => {
    stubFetch({ signedIn: true });

    await runWidget();
    await vi.advanceTimersByTimeAsync(120_000);

    const listCalls = calls.filter(c => !c.url.includes(REFRESH) && !c.url.includes(CAN_COMMENT));
    expect(listCalls.length).toBeGreaterThan(0);
    expect(listCalls.every(c => c.init?.credentials === 'omit')).toBe(true);
  });

  it('does not paint "Sign in to comment" at a signed-in viewer while capability is unknown', async () => {
    // openPanel renders synchronously, before the credential exists. Gating the prompt on
    // !token alone showed a signed-in viewer the one string this change exists to remove.
    stubFetch({ signedIn: true });
    await runWidget();

    clickLauncher(); // synchronous render, nothing resolved yet
    expect(document.getElementById('b4m-signin')).toBeNull();

    await vi.advanceTimersByTimeAsync(0);
    expect(document.getElementById('b4m-ta')).not.toBeNull();
  });

  it('skips the can-comment round trip entirely for a signed-out viewer', async () => {
    stubFetch({ signedIn: false });

    await runWidget();
    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);

    expect(calls.some(c => c.url.includes(CAN_COMMENT))).toBe(false);
    expect(document.getElementById('b4m-signin')).not.toBeNull();
  });

  // The visibilitychange handler used to re-check capability unconditionally. That was free when
  // loadCanComment was a bare fetch, but it now begins with ensureToken(), so on a public
  // artifact whose panel was never opened a backgrounded tab would start an exchange purely by
  // being refocused - the same cost the lazy design exists to avoid, on a path a reader reaches
  // without ever interacting. Both directions are pinned: skipped while capability is unknown,
  // still performed once it is known.
  it('does not start auth traffic when a tab refocuses before the panel is opened', async () => {
    stubFetch({ signedIn: true });
    await runWidget();

    refocusTab();
    await vi.advanceTimersByTimeAsync(0);

    expect(refreshCalls()).toHaveLength(0);
    expect(canCommentCalls()).toHaveLength(0);
  });

  it('still re-checks capability on refocus once it has been established', async () => {
    // The guard must not be satisfied by simply never re-checking - a revoked or newly granted
    // ability to comment should still be picked up when the viewer comes back to the tab.
    stubFetch({ signedIn: true });
    await runWidget();
    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);
    expect(canCommentCalls()).toHaveLength(1);

    refocusTab();
    await vi.advanceTimersByTimeAsync(0);

    expect(canCommentCalls()).toHaveLength(2); // re-checked
    expect(refreshCalls()).toHaveLength(1); // but on the cached token, no second exchange
  });

  it('recovers a session that expires while the page is open', async () => {
    // A page can outlive the 30-minute access-token TTL many times over.
    let tokenGeneration = 0;
    let listSeenStale = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        calls.push({ url, init });
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (url.includes(REFRESH)) {
          tokenGeneration++;
          return Promise.resolve(res(200, { accessToken: 'token.gen' + tokenGeneration }));
        }
        if (url.includes(CAN_COMMENT)) return Promise.resolve(res(200, { commentPolicy: 'open', canComment: true }));
        // The first-generation token is rejected as expired; the second is accepted.
        if (auth === 'Bearer token.gen1') {
          listSeenStale = true;
          return Promise.resolve(res(401, {}));
        }
        return Promise.resolve(res(200, { commentPolicy: 'open', annotations: [] }));
      })
    );

    await runWidget();
    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenGeneration).toBe(1);

    // The poll loop is armed at init, before the panel opened, so the first tick is the
    // closed-panel cadence (60s) rather than the open one.
    await vi.advanceTimersByTimeAsync(70000); // a poll fires with the now-stale token

    expect(listSeenStale).toBe(true);
    expect(tokenGeneration).toBe(2); // re-exchanged rather than dead-ending
  });
});

/**
 * The "Save as PDF" binder. It ships in the same file as the comment overlay because the
 * Approach-B wrapper CSP admits exactly one script - so the binder must survive the
 * overlay's early return on an artifact that has comments turned off, which is the case
 * these cover. It never touches the network, hence no fetch stub here.
 */
describe('publish widget - Save as PDF binder', () => {
  let docListeners: Array<[string, EventListener]> = [];
  const realDocumentAdd = document.addEventListener.bind(document);

  beforeEach(() => {
    docListeners = [];
    document.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      docListeners.push([type, fn]);
      realDocumentAdd(type, fn, opts);
    }) as typeof document.addEventListener;
  });

  afterEach(() => {
    docListeners.forEach(([type, fn]) => document.removeEventListener(type, fn));
    document.addEventListener = realDocumentAdd as typeof document.addEventListener;
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  /** A wrapper with the print button and NO annotate root - comments off. */
  function mountWrapper(buttonClass: string): { button: HTMLButtonElement; post: ReturnType<typeof vi.fn> } {
    document.body.innerHTML = `<button class="${buttonClass}" type="button" hidden>Save as PDF</button><iframe></iframe>`;
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    const post = vi.fn();
    (frame.contentWindow as Window).postMessage = post as unknown as Window['postMessage'];
    return { button: document.querySelector(`.${buttonClass}`) as HTMLButtonElement, post };
  }

  it('reveals the bar button and asks the frame to print itself on click', () => {
    const { button, post } = mountWrapper('b4m-bar-print');

    eval(widgetSource());

    expect(button.hidden).toBe(false); // server ships it hidden; JS is what makes it real
    button.click();

    expect(post).toHaveBeenCalledWith({ b4m: 'print' }, '*');
  });

  it('binds the floating variant the same way', () => {
    const { button, post } = mountWrapper('b4m-print');

    eval(widgetSource());
    button.click();

    expect(button.hidden).toBe(false);
    expect(post).toHaveBeenCalledWith({ b4m: 'print' }, '*');
  });

  it('claims Cmd+P on the wrapper, which would otherwise print the clipped frame', () => {
    const { post } = mountWrapper('b4m-bar-print');

    eval(widgetSource());
    const meta = new KeyboardEvent('keydown', { key: 'p', metaKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(meta);

    expect(post).toHaveBeenCalledWith({ b4m: 'print' }, '*');
    expect(meta.defaultPrevented).toBe(true);
  });

  it('leaves a plain p keypress alone', () => {
    const { post } = mountWrapper('b4m-bar-print');

    eval(widgetSource());
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true, cancelable: true }));

    expect(post).not.toHaveBeenCalled();
  });

  it('does not hijack the shortcut while typing in the comment box', () => {
    const { post } = mountWrapper('b4m-bar-print');
    const box = document.createElement('textarea');
    document.body.appendChild(box);

    eval(widgetSource());
    // macOS: Ctrl+P inside a text field is cursor-up, not print.
    const ctrl = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true });
    box.dispatchEvent(ctrl);

    expect(post).not.toHaveBeenCalled();
    expect(ctrl.defaultPrevented).toBe(false);
  });

  it('does not throw on a wrapper with no iframe at all', () => {
    document.body.innerHTML = '<button class="b4m-bar-print" type="button" hidden></button>';

    expect(() => eval(widgetSource())).not.toThrow();
    expect((document.querySelector('.b4m-bar-print') as HTMLButtonElement).hidden).toBe(true);
  });
});

describe('publish widget - sign-up CTAs for a signed-in viewer', () => {
  let winListeners: Array<[string, EventListener]> = [];
  const realWindowAdd = window.addEventListener.bind(window);

  beforeEach(() => {
    winListeners = [];
    window.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      winListeners.push([type, fn]);
      realWindowAdd(type, fn, opts);
    }) as typeof window.addEventListener;
  });

  afterEach(() => {
    winListeners.forEach(([type, fn]) => window.removeEventListener(type, fn));
    window.addEventListener = realWindowAdd as typeof window.addEventListener;
    window.localStorage.clear();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  function persistSession(state: { hasSession: boolean; expired: boolean }): void {
    window.localStorage.setItem(
      ACCESS_TOKEN_STORAGE_KEY,
      JSON.stringify({ state: { ...state, expiredReason: null }, version: 1 })
    );
  }

  /** The wrapper around a gated render: hidden bar CTA + a frame marked as carrying the bridge. */
  function mountGatedWrapper(marked = true): { cta: HTMLAnchorElement; post: ReturnType<typeof vi.fn>; frame: Window } {
    document.body.innerHTML =
      `<iframe${marked ? ' data-b4m-gate' : ''}></iframe>` +
      '<div class="b4m-bar"><a class="b4m-bar-cta" href="https://acme.example/" hidden>Try Acme</a></div>';
    const frame = (document.querySelector('iframe') as HTMLIFrameElement).contentWindow as Window;
    const post = vi.fn();
    frame.postMessage = post as unknown as Window['postMessage'];
    return { cta: document.querySelector('.b4m-bar-cta') as HTMLAnchorElement, post, frame };
  }

  it('reveals the bar CTA and asks the frame to drop the gate', () => {
    persistSession({ hasSession: true, expired: false });
    const { cta, post } = mountGatedWrapper();

    eval(widgetSource());

    expect(cta.hidden).toBe(false);
    expect(post).toHaveBeenCalledWith({ b4m: 'member' }, '*');
  });

  it('re-sends when the bridge announces itself after the widget ran', () => {
    persistSession({ hasSession: true, expired: false });
    const { post, frame } = mountGatedWrapper();

    eval(widgetSource());
    post.mockClear();
    window.dispatchEvent(new MessageEvent('message', { data: { b4m: 'gate-ready' }, source: frame }));

    expect(post).toHaveBeenCalledWith({ b4m: 'member' }, '*');
  });

  it('ignores a gate-ready from anything but the frame', () => {
    persistSession({ hasSession: true, expired: false });
    const { post } = mountGatedWrapper();

    eval(widgetSource());
    post.mockClear();
    window.dispatchEvent(new MessageEvent('message', { data: { b4m: 'gate-ready' }, source: window }));

    expect(post).not.toHaveBeenCalled();
  });

  it('leaves an anonymous viewer the gate and no bar CTA', () => {
    const { cta, post } = mountGatedWrapper();

    eval(widgetSource());

    expect(cta.hidden).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it('treats an ended session as anonymous', () => {
    persistSession({ hasSession: false, expired: true });
    const { cta, post } = mountGatedWrapper();

    eval(widgetSource());

    expect(cta.hidden).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it('never tells a frame without a gate that the viewer is signed in', () => {
    persistSession({ hasSession: true, expired: false });
    const { cta, post } = mountGatedWrapper(false);

    eval(widgetSource());

    expect(cta.hidden).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not throw on unreadable storage', () => {
    window.localStorage.setItem(ACCESS_TOKEN_STORAGE_KEY, '{not json');
    const { cta } = mountGatedWrapper();

    expect(() => eval(widgetSource())).not.toThrow();
    expect(cta.hidden).toBe(true);
  });
});

describe('publish widget - Published-gear view report', () => {
  const VIEW = '/api/publish/view';
  const SESSION_KEY = 'access-token-storage';

  let docListeners: Array<[string, EventListener]> = [];
  const realDocumentAdd = document.addEventListener.bind(document);

  beforeEach(() => {
    calls = [];
    docListeners = [];
    document.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      docListeners.push([type, fn]);
      realDocumentAdd(type, fn, opts);
    }) as typeof document.addEventListener;
    vi.useFakeTimers();
  });

  afterEach(() => {
    docListeners.forEach(([type, fn]) => document.removeEventListener(type, fn));
    document.addEventListener = realDocumentAdd as typeof document.addEventListener;
    window.localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  /** A comments-off wrapper, with or without the serve route's count-view marker. */
  function mountWrapper({ marked, comments = false }: { marked: boolean; comments?: boolean }): void {
    document.body.innerHTML =
      (comments
        ? '<div id="b4m-annotate-root" data-public-id="pub_1" data-comment-policy="open" data-title="T"></div>'
        : '') +
      '<iframe></iframe>' +
      `<script src="/api/publish/widget"${marked ? ' data-b4m-count-view' : ''} defer></script>`;
  }

  /** The app's persisted session flag, shaped as zustand persist writes it. */
  function believeSignedIn(hasSession: boolean): void {
    window.localStorage.setItem(SESSION_KEY, JSON.stringify({ state: { hasSession }, version: 1 }));
  }

  const viewCalls = () => calls.filter(c => c.url.includes(VIEW));

  it('reports a signed-in viewer with a Bearer and the page path', async () => {
    mountWrapper({ marked: true });
    believeSignedIn(true);
    stubFetch({ signedIn: true });

    await runWidget();

    expect(viewCalls()).toHaveLength(1);
    const { init } = viewCalls()[0];
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer fresh.token');
    // A passphrase gate's proof cookie must be able to ride along.
    expect(init?.credentials).toBe('same-origin');
    expect(JSON.parse(String(init?.body))).toEqual({ path: window.location.pathname });
  });

  it('costs a reader with no session flag ZERO auth requests', async () => {
    mountWrapper({ marked: true });
    stubFetch({ signedIn: false });

    await runWidget();

    expect(refreshCalls()).toHaveLength(0);
    expect(viewCalls()).toHaveLength(0);
  });

  it('does not report when the exchange finds no live session behind the flag', async () => {
    mountWrapper({ marked: true });
    believeSignedIn(true);
    stubFetch({ signedIn: false });

    await runWidget();

    expect(refreshCalls()).toHaveLength(1);
    expect(viewCalls()).toHaveLength(0);
  });

  it('does nothing once the serve route stops marking the tag', async () => {
    mountWrapper({ marked: false });
    believeSignedIn(true);
    stubFetch({ signedIn: true });

    await runWidget();

    expect(refreshCalls()).toHaveLength(0);
    expect(viewCalls()).toHaveLength(0);
  });

  it('shares one exchange with the comment overlay once its panel is opened', async () => {
    mountWrapper({ marked: true, comments: true });
    believeSignedIn(true);
    stubFetch({ signedIn: true });

    await runWidget();
    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);

    expect(viewCalls()).toHaveLength(1);
    expect(refreshCalls()).toHaveLength(1);
  });

  it('survives a malformed session flag', async () => {
    mountWrapper({ marked: true });
    window.localStorage.setItem(SESSION_KEY, '{not json');
    stubFetch({ signedIn: true });

    await expect(runWidget()).resolves.toBeUndefined();
    expect(viewCalls()).toHaveLength(0);
  });
});

describe('publish widget - pin anchor text', () => {
  beforeEach(() => {
    calls = [];
    addedDocListeners = [];
    document.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      addedDocListeners.push([type, fn]);
      nativeAddEventListener(type, fn, opts);
    }) as typeof document.addEventListener;
    vi.useFakeTimers();
    mountWidget();
  });

  afterEach(() => {
    addedDocListeners.forEach(([type, fn]) => document.removeEventListener(type, fn));
    document.addEventListener = nativeAddEventListener as typeof document.addEventListener;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Drop a pin carrying `extra` on the pin-dropped message, post a comment, return the POSTed anchor. */
  async function postedAnchor(extra: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    stubFetch({ signedIn: true });
    await runWidget();
    clickLauncher();
    await vi.advanceTimersByTimeAsync(0);

    (document.getElementById('b4m-pintog') as HTMLButtonElement).click();
    const frame = document.querySelector('iframe')!.contentWindow as Window;
    window.dispatchEvent(
      new MessageEvent('message', { data: { b4m: 'pin-dropped', x: 0.5, y: 0.25, ...extra }, source: frame })
    );
    (document.getElementById('b4m-ta') as HTMLTextAreaElement).value = 'note';
    (document.getElementById('b4m-send') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);

    const post = calls.find(c => c.init?.method === 'POST' && !c.url.includes(REFRESH));
    return (JSON.parse(post!.init!.body as string) as { anchor?: Record<string, unknown> }).anchor;
  }

  it('forwards trimmed, whitespace-collapsed text', async () => {
    expect(await postedAnchor({ text: '  Hello\n world ' })).toEqual({ x: 0.5, y: 0.25, elementText: 'Hello world' });
  });

  it('truncates long text to the anchor text cap', async () => {
    const anchor = await postedAnchor({ text: 'a'.repeat(ANNOTATION_ANCHOR_TEXT_MAX + 300) });
    expect(anchor?.elementText).toBe('a'.repeat(ANNOTATION_ANCHOR_TEXT_MAX));
  });

  it('drops a non-string value but keeps the pin', async () => {
    expect(await postedAnchor({ text: {} })).toEqual({ x: 0.5, y: 0.25 });
  });

  it('keeps the pin when the message has no text (older cached bridge)', async () => {
    expect(await postedAnchor({})).toEqual({ x: 0.5, y: 0.25 });
  });

  it('drops whitespace-only text', async () => {
    expect(await postedAnchor({ text: ' \n\t ' })).toEqual({ x: 0.5, y: 0.25 });
  });
});

describe('publish widget - artifact event bridge', () => {
  const EVENT = '/api/publish/event';
  let winListeners: Array<[string, EventListener]> = [];
  const realWindowAdd = window.addEventListener.bind(window);

  beforeEach(() => {
    calls = [];
    winListeners = [];
    window.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      winListeners.push([type, fn]);
      realWindowAdd(type, fn, opts);
    }) as typeof window.addEventListener;
    vi.useFakeTimers();
    document.body.innerHTML = '<iframe></iframe>';
  });

  afterEach(() => {
    winListeners.forEach(([type, fn]) => window.removeEventListener(type, fn));
    window.addEventListener = realWindowAdd as typeof window.addEventListener;
    window.localStorage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  const frameWindow = () => (document.querySelector('iframe') as HTMLIFrameElement).contentWindow as Window;
  const eventCalls = () => calls.filter(c => c.url.includes(EVENT));
  const eventBodies = () => eventCalls().map(c => JSON.parse(String(c.init?.body)));

  async function fromFrame(data: unknown, source: Window | null = frameWindow()): Promise<void> {
    window.dispatchEvent(new MessageEvent('message', { data, source }));
    await vi.advanceTimersByTimeAsync(0);
  }

  it('forwards an image save from the artifact frame with keepalive and no credential', async () => {
    stubFetch({ signedIn: false });
    await runWidget();

    await fromFrame({ b4m: 'event', name: 'save_image' });

    expect(eventCalls()).toHaveLength(1);
    const { url, init } = eventCalls()[0];
    expect(url).toBe(window.location.origin + EVENT);
    expect(init?.method).toBe('POST');
    expect(init?.keepalive).toBe(true);
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(eventBodies()[0]).toEqual({ path: window.location.pathname, name: 'save_image' });
    expect(refreshCalls()).toHaveLength(0);
  });

  it('normalizes a search term before sending it', async () => {
    stubFetch({ signedIn: false });
    await runWidget();

    await fromFrame({ b4m: 'event', name: 'search', term: '  Oakland,\n CA ' });

    expect(eventBodies()).toEqual([{ path: window.location.pathname, name: 'search', term: 'oakland, ca' }]);
  });

  it('ignores messages that are not from the artifact frame', async () => {
    stubFetch({ signedIn: false });
    await runWidget();

    await fromFrame({ b4m: 'event', name: 'save_image' }, window);

    expect(eventCalls()).toHaveLength(0);
  });

  it.each([
    ['an unknown event name', { b4m: 'event', name: 'click' }],
    ['a search with no usable term', { b4m: 'event', name: 'search', term: '  ' }],
    ['a search term with control characters', { b4m: 'event', name: 'search', term: 'a\u0007b' }],
    ['a non-event message', { b4m: 'ready' }],
    ['a string payload', 'save_image'],
  ])('drops %s', async (_label, data) => {
    stubFetch({ signedIn: false });
    await runWidget();

    await fromFrame(data);

    expect(eventCalls()).toHaveLength(0);
  });

  it('ignores the same search repeated within two seconds', async () => {
    stubFetch({ signedIn: false });
    await runWidget();

    await fromFrame({ b4m: 'event', name: 'search', term: 'Oakland' });
    await fromFrame({ b4m: 'event', name: 'search', term: 'oakland' });
    await vi.advanceTimersByTimeAsync(2500);
    await fromFrame({ b4m: 'event', name: 'search', term: 'Oakland' });

    expect(eventCalls()).toHaveLength(2);
  });

  it('sends at most 20 events per page load', async () => {
    stubFetch({ signedIn: false });
    await runWidget();

    for (let i = 0; i < 25; i++) await fromFrame({ b4m: 'event', name: 'save_image' });

    expect(eventCalls()).toHaveLength(20);
  });

  it('attaches a token the page already holds, without a new exchange', async () => {
    document.body.innerHTML = '<iframe></iframe><script src="/api/publish/widget" data-b4m-count-view defer></script>';
    window.localStorage.setItem('access-token-storage', JSON.stringify({ state: { hasSession: true }, version: 1 }));
    stubFetch({ signedIn: true });
    await runWidget();

    await fromFrame({ b4m: 'event', name: 'save_image' });

    expect(refreshCalls()).toHaveLength(1);
    expect((eventCalls()[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer fresh.token');
  });

  it('exchanges once for a signed-in viewer when no view report holds a token', async () => {
    window.localStorage.setItem('access-token-storage', JSON.stringify({ state: { hasSession: true }, version: 1 }));
    stubFetch({ signedIn: true });
    await runWidget();
    expect(refreshCalls()).toHaveLength(0);

    await fromFrame({ b4m: 'event', name: 'save_image' });
    await fromFrame({ b4m: 'event', name: 'search', term: 'Oakland' });

    expect(refreshCalls()).toHaveLength(1);
    expect(eventCalls()).toHaveLength(2);
    for (const call of eventCalls()) {
      expect((call.init?.headers as Record<string, string>).Authorization).toBe('Bearer fresh.token');
    }
  });

  describe('page view report', () => {
    const REPORT_TAG = '<script src="/api/publish/widget" data-b4m-report-view defer></script>';
    const signIn = () =>
      window.localStorage.setItem('access-token-storage', JSON.stringify({ state: { hasSession: true }, version: 1 }));
    const viewReports = () => eventBodies().filter(b => b.name === 'view');

    it('sends one anonymous view with no exchange', async () => {
      document.body.innerHTML = `<iframe></iframe>${REPORT_TAG}`;
      stubFetch({ signedIn: false });
      await runWidget();

      expect(viewReports()).toEqual([{ path: window.location.pathname, name: 'view' }]);
      expect(eventCalls()[0].init?.keepalive).toBe(true);
      expect((eventCalls()[0].init?.headers as Record<string, string>).Authorization).toBeUndefined();
      expect(refreshCalls()).toHaveLength(0);
    });

    it('attaches a Bearer for a signed-in reader', async () => {
      document.body.innerHTML = `<iframe></iframe>${REPORT_TAG}`;
      signIn();
      stubFetch({ signedIn: true });
      await runWidget();

      expect(viewReports()).toHaveLength(1);
      expect((eventCalls()[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer fresh.token');
      expect(refreshCalls()).toHaveLength(1);
    });

    it('shares one exchange with the Published-gear report', async () => {
      document.body.innerHTML =
        '<iframe></iframe><script src="/api/publish/widget" data-b4m-count-view data-b4m-report-view defer></script>';
      signIn();
      stubFetch({ signedIn: true });
      await runWidget();

      expect(refreshCalls()).toHaveLength(1);
      expect(viewReports()).toHaveLength(1);
      expect(calls.filter(c => c.url.includes('/api/publish/view'))).toHaveLength(1);
    });

    it('sends no view without the marker', async () => {
      stubFetch({ signedIn: false });
      await runWidget();

      expect(eventCalls()).toHaveLength(0);
    });

    it('ignores a view the artifact frame tries to report', async () => {
      stubFetch({ signedIn: false });
      await runWidget();

      await fromFrame({ b4m: 'event', name: 'view' });

      expect(eventCalls()).toHaveLength(0);
    });
  });

  it('costs an anonymous reader ZERO exchanges however many events the artifact sends', async () => {
    stubFetch({ signedIn: true });
    await runWidget();

    await fromFrame({ b4m: 'event', name: 'save_image' });
    await fromFrame({ b4m: 'event', name: 'search', term: 'Oakland' });

    expect(eventCalls()).toHaveLength(2);
    expect(refreshCalls()).toHaveLength(0);
  });
});
