// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMetaEvent, buildSSEEvent, serializeSSEEvent, SSE_DONE_SIGNAL } from '@bike4mind/common';
import { EMBED_WIDGET_JS, renderEmbedWidgetHtml, type EmbedWidgetConfig } from './embedWidgetPage';

// Exercise the EXACT IIFE the page ships (not a copy) in a real DOM against a
// stubbed fetch - string-only assertions previously let a byte-cap bug through.

const CONFIG: EmbedWidgetConfig = { embedKey: 'b4m_live_x', agentId: 'a1' };

/** An SSE Response whose body streams the given text as content frames + [DONE]. */
function sseResponse(text: string) {
  const chunks = [
    serializeSSEEvent(buildMetaEvent('req-1')),
    serializeSSEEvent(buildSSEEvent(['', text])),
    SSE_DONE_SIGNAL,
  ];
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body };
}

/** Render the real page markup into the jsdom document, seed config, run the IIFE. */
function mountWidget(config: EmbedWidgetConfig = CONFIG): void {
  const html = renderEmbedWidgetHtml(config);
  const bodyInner = html.slice(html.indexOf('<body>') + '<body>'.length, html.indexOf('<script>'));
  document.body.innerHTML = bodyInner;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).__B4M_EMBED__ = {
    ...config,
    sessionPath: '/api/embed/session',
    chatPath: '/api/embed/chat',
    historyPath: '/api/embed/history',
  };

  // Each mount adds a window 'message' listener; track it so afterEach can drop it, or every earlier
  // test's widget would also answer the next test's messages.
  const add = vi.spyOn(window, 'addEventListener');
  (0, eval)(EMBED_WIDGET_JS);
  for (const [type, fn] of add.mock.calls) if (type === 'message') mountedListeners.push(fn as EventListener);
  add.mockRestore();
}

const mountedListeners: EventListener[] = [];

function type(text: string): void {
  const input = document.getElementById('b4m-input') as HTMLTextAreaElement;
  input.value = text;
  (document.getElementById('b4m-send') as HTMLButtonElement).click();
}

afterEach(() => {
  for (const fn of mountedListeners.splice(0)) window.removeEventListener('message', fn);
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (window as any).__B4M_EMBED__;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (window as any).__b4mEmbedMounted;
});

describe('embed widget runtime (real IIFE in jsdom)', () => {
  it('mints a session then streams an assistant reply into the transcript', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/embed/session') return { ok: true, status: 200, json: async () => ({ session_token: 'tok' }) };
      return sseResponse('hello from the agent');
    });
    vi.stubGlobal('fetch', fetchMock);

    mountWidget();
    type('hi there');

    await vi.waitFor(() => {
      expect(document.querySelector('.b4m-msg-assistant')?.textContent).toBe('hello from the agent');
    });
    // session minted, then chat called, in that order
    expect(fetchMock.mock.calls[0][0]).toBe('/api/embed/session');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/embed/chat');
    // input re-enabled after the stream finishes
    expect((document.getElementById('b4m-input') as HTMLTextAreaElement).disabled).toBe(false);
  });

  it('re-mints once on a 401 and retries the chat', async () => {
    let chatCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/embed/session') return { ok: true, status: 200, json: async () => ({ session_token: 'tok' }) };
      chatCalls += 1;
      if (chatCalls === 1) return { ok: false, status: 401, headers: { get: () => 'application/json' } };
      return sseResponse('after remint');
    });
    vi.stubGlobal('fetch', fetchMock);

    mountWidget();
    type('hi');

    await vi.waitFor(() => {
      expect(document.querySelector('.b4m-msg-assistant')?.textContent).toBe('after remint');
    });
    // session minted twice (initial + re-mint), chat attempted twice
    expect(fetchMock.mock.calls.filter(c => c[0] === '/api/embed/session')).toHaveLength(2);
    expect(chatCalls).toBe(2);
  });

  it('caps the resent history by UTF-8 bytes so a huge CJK turn stays under 1MB', async () => {
    let chatBody = '';
    const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
      if (url === '/api/embed/session') return { ok: true, status: 200, json: async () => ({ session_token: 'tok' }) };
      chatBody = init?.body ?? '';
      return sseResponse('ok');
    });
    vi.stubGlobal('fetch', fetchMock);

    mountWidget();
    // ~890k code units of a 3-byte CJK char = ~2.67MB UTF-8: under a naive
    // code-unit cap but over the route's 1mb byte limit if not measured in bytes.
    type('中'.repeat(890_000));

    await vi.waitFor(() => expect(chatBody).not.toBe(''));
    expect(new TextEncoder().encode(chatBody).length).toBeLessThan(1_000_000);
  });

  it('renders an https logo image in the header with the title as alt text', () => {
    mountWidget({ ...CONFIG, displayName: 'Acme Support', logoUrl: 'https://logos.example/acme.png' });
    const logo = document.querySelector('#b4m-header img#b4m-logo') as HTMLImageElement;
    expect(logo).toBeTruthy();
    expect(logo.src).toBe('https://logos.example/acme.png');
    expect(logo.alt).toBe('Acme Support');
    expect(document.querySelector('#b4m-header span')?.textContent).toBe('Acme Support');
  });

  it('removes the logo from the header when it fails to load', () => {
    mountWidget({ ...CONFIG, logoUrl: 'https://logos.example/broken.png' });
    const logo = document.getElementById('b4m-logo') as HTMLImageElement;
    expect(logo).toBeTruthy();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (logo as any).onerror();
    expect(document.getElementById('b4m-logo')).toBeNull();
  });

  it.each([['javascript:alert(1)'], ['http://logos.example/acme.png'], ['//logos.example/acme.png']])(
    'renders no logo for a non-https logoUrl (%s) even if it reached the config',
    logoUrl => {
      mountWidget({ ...CONFIG, logoUrl });
      expect(document.getElementById('b4m-logo')).toBeNull();
    }
  );

  it('renders the header title without a logo when no logoUrl is configured', () => {
    mountWidget({ ...CONFIG, displayName: 'Plain' });
    expect(document.getElementById('b4m-logo')).toBeNull();
    expect(document.querySelector('#b4m-header span')?.textContent).toBe('Plain');
  });

  it('renders the footer only when a poweredByLabel is present', () => {
    mountWidget({ ...CONFIG, poweredByLabel: 'Powered by Bike4Mind' });
    expect(document.getElementById('b4m-footer')?.textContent).toBe('Powered by Bike4Mind');

    document.body.innerHTML = '';
    mountWidget(CONFIG);
    // The server omitting the label IS the hide-branding transport; the widget
    // must render nothing rather than a fallback.
    expect(document.getElementById('b4m-footer')?.textContent).toBe('');
  });
});

describe('embed widget runtime - page context from the host page', () => {
  const HOST = 'https://news.example.com';
  const CTX = { url: HOST + '/a', title: 'Story A', text: 'Article body A' };
  let hostWindow: Window;

  function chatBodies(fetchMock: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
    return fetchMock.mock.calls
      .filter(c => c[0] === '/api/embed/chat')
      .map(c => JSON.parse((c[1] as { body: string }).body));
  }

  function setup() {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/embed/session') return { ok: true, status: 200, json: async () => ({ session_token: 'tok' }) };
      return sseResponse('ok');
    });
    vi.stubGlobal('fetch', fetchMock);
    // jsdom's top window is its own parent; stand in a real second Window as the host.
    const hostFrame = document.createElement('iframe');
    document.documentElement.appendChild(hostFrame);
    hostWindow = hostFrame.contentWindow as Window;
    Object.defineProperty(window, 'parent', { value: hostWindow, configurable: true });
    mountWidget({ ...CONFIG, allowedOrigins: [HOST] });
    return fetchMock;
  }

  function post(data: unknown, origin = HOST, source: Window = hostWindow): void {
    window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
  }

  async function sendAndGetBody(fetchMock: ReturnType<typeof vi.fn>, text: string) {
    const before = chatBodies(fetchMock).length;
    type(text);
    await vi.waitFor(() => expect(chatBodies(fetchMock).length).toBe(before + 1));
    await vi.waitFor(() => expect((document.getElementById('b4m-input') as HTMLTextAreaElement).disabled).toBe(false));
    return chatBodies(fetchMock)[before];
  }

  afterEach(() => {
    // Drop the own-property override so the prototype getter comes back.
    delete (window as unknown as { parent?: Window }).parent;
    document.querySelectorAll('html > iframe').forEach(f => f.remove());
  });

  it('accepts context from the parent on an allowed origin and sends the latest one in the chat body', async () => {
    const fetchMock = setup();
    post({ type: 'b4m:page-context', context: CTX });
    expect((await sendAndGetBody(fetchMock, 'q1')).pageContext).toEqual(CTX);

    post({ type: 'b4m:page-context', context: { url: HOST + '/b' } });
    expect((await sendAndGetBody(fetchMock, 'q2')).pageContext).toEqual({ url: HOST + '/b' });
  });

  it.each([
    ['a wrong origin', () => post({ type: 'b4m:page-context', context: CTX }, 'https://evil.example')],
    ['a window that is not the parent', () => post({ type: 'b4m:page-context', context: CTX }, HOST, window)],
    ['a wrong type', () => post({ type: 'other', context: CTX })],
    ['a missing url', () => post({ type: 'b4m:page-context', context: { title: 'x' } })],
    ['a non-string text', () => post({ type: 'b4m:page-context', context: { url: HOST, text: 5 } })],
    ['a non-string title', () => post({ type: 'b4m:page-context', context: { url: HOST, title: 5 } })],
    ['an empty url', () => post({ type: 'b4m:page-context', context: { url: '' } })],
    ['a non-object payload', () => post('b4m:page-context')],
  ])('ignores a message from %s', async (_label, send) => {
    const fetchMock = setup();
    send();
    expect((await sendAndGetBody(fetchMock, 'q')).pageContext).toBeUndefined();
  });

  it('treats a null title or text as absent', async () => {
    const fetchMock = setup();
    post({ type: 'b4m:page-context', context: { url: HOST + '/n', title: null, text: null } });
    expect((await sendAndGetBody(fetchMock, 'q')).pageContext).toEqual({ url: HOST + '/n' });
  });

  it('trims oversized fields to the caps', async () => {
    const fetchMock = setup();
    post({
      type: 'b4m:page-context',
      context: { url: HOST + '/' + 'u'.repeat(3000), title: 't'.repeat(500), text: 'x'.repeat(25_000) },
    });
    const ctx = (await sendAndGetBody(fetchMock, 'q')).pageContext as Record<string, string>;
    expect(ctx.url).toHaveLength(2048);
    expect(ctx.title).toHaveLength(300);
    expect(ctx.text).toHaveLength(20_000);
  });

  it('keeps history + context under the body cap', async () => {
    const fetchMock = setup();
    post({ type: 'b4m:page-context', context: { url: HOST, text: '\u4e2d'.repeat(20_000) } });
    const body = await sendAndGetBody(fetchMock, '\u4e2d'.repeat(890_000));
    expect(body.pageContext).toBeDefined();
    expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThan(1_000_000);
  });

  it('drops an old turn that only fits the history budget without the context', async () => {
    const fetchMock = setup();
    post({ type: 'b4m:page-context', context: { url: HOST, text: '\u4e2d'.repeat(20_000) } });
    // ~60KB of context leaves ~840KB for history. Turn 1 (~825KB) fits; with turn 2 (~60KB) the
    // history is ~885KB: under the 900KB cap alone, over the budget, so turn 1 must go.
    await sendAndGetBody(fetchMock, '\u4e2d'.repeat(275_000));
    const body = await sendAndGetBody(fetchMock, '\u4e2d'.repeat(20_000));
    expect(new TextEncoder().encode(JSON.stringify(body.messages)).length).toBeLessThan(100_000);
  });
});

describe('embed widget runtime - signed-in session from the host page', () => {
  const HOST = 'https://news.example.com';
  let hostWindow: Window;

  /** `chat` answers each /api/embed/chat call from the bearer token it carries. */
  function setup(
    chat: (token: string) => unknown,
    mint: () => unknown = () => ({ ok: true, status: 200, json: async () => ({ session_token: 'anon' }) }),
    extra: Partial<EmbedWidgetConfig> = {},
    savedMessages: unknown[] = []
  ) {
    const fetchMock = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
      if (url === '/api/embed/session') return mint();
      if (url === '/api/embed/history')
        return { ok: true, status: 200, json: async () => ({ messages: savedMessages }) };
      return chat((init?.headers?.Authorization ?? '').replace('Bearer ', ''));
    });
    vi.stubGlobal('fetch', fetchMock);
    const hostFrame = document.createElement('iframe');
    document.documentElement.appendChild(hostFrame);
    hostWindow = hostFrame.contentWindow as Window;
    Object.defineProperty(window, 'parent', { value: hostWindow, configurable: true });
    mountWidget({ ...CONFIG, allowedOrigins: [HOST], ...extra });
    return fetchMock;
  }

  /** A JWT-shaped token whose payload carries `exp` (seconds); the widget only reads it. */
  const jwtExpiringIn = (seconds: number) =>
    'h.' + btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).replace(/=+$/, '') + '.s';
  const inputDisabled = () => (document.getElementById('b4m-input') as HTMLTextAreaElement).disabled;
  /** The sign-in gate's message, or undefined when the gate is not shown. */
  const gateText = () => document.querySelector('#b4m-transcript .b4m-gate > div')?.textContent;

  const mints = (f: ReturnType<typeof vi.fn>) => f.mock.calls.filter(c => c[0] === '/api/embed/session').length;
  const chatTokens = (f: ReturnType<typeof vi.fn>) =>
    f.mock.calls
      .filter(c => c[0] === '/api/embed/chat')
      .map(c => (c[1] as { headers: Record<string, string> }).headers.Authorization);
  const session = (token: unknown, origin = HOST, source: Window = hostWindow) =>
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'b4m:session', token }, origin, source }));
  const lastBubble = () => document.querySelector('#b4m-transcript > :last-child')?.textContent;
  const idle = () =>
    vi.waitFor(() => expect((document.getElementById('b4m-input') as HTMLTextAreaElement).disabled).toBe(false));
  const unauthorized = { ok: false, status: 401, headers: { get: () => '' } };

  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as { parent?: Window }).parent;
    document.querySelectorAll('html > iframe').forEach(f => f.remove());
  });

  it('chats with the host session and never mints an anonymous one', async () => {
    const fetchMock = setup(() => sseResponse('hi'));
    session('host-tok');
    type('q');
    await idle();
    expect(chatTokens(fetchMock)).toEqual(['Bearer host-tok']);
    expect(mints(fetchMock)).toBe(0);
  });

  it.each([
    ['a wrong origin', () => session('host-tok', 'https://evil.example')],
    ['a window that is not the parent', () => session('host-tok', HOST, window)],
    ['an over-long token', () => session('x'.repeat(5000))],
    ['a non-string token', () => session(42)],
  ])('ignores a session from %s', async (_label, send) => {
    const fetchMock = setup(() => sseResponse('hi'));
    send();
    type('q');
    await idle();
    expect(chatTokens(fetchMock)).toEqual(['Bearer anon']);
  });

  it('on expiry asks the host for a new session and retries with it, without minting', async () => {
    const fetchMock = setup(token => (token === 'old' ? unauthorized : sseResponse('hi')));
    const ask = vi.spyOn(hostWindow, 'postMessage').mockImplementation(() => session('new'));
    session('old');
    type('q');
    await idle();
    expect(ask).toHaveBeenCalledWith({ type: 'b4m:session-refresh' }, HOST);
    expect(chatTokens(fetchMock)).toEqual(['Bearer old', 'Bearer new']);
    expect(mints(fetchMock)).toBe(0);
    expect(lastBubble()).toBe('hi');
  });

  it('tells the reader to sign in again when the host does not answer, still without minting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fetchMock = setup(() => unauthorized);
    vi.spyOn(hostWindow, 'postMessage').mockImplementation(() => {});
    session('old');
    type('q');
    await vi.waitFor(() => expect(chatTokens(fetchMock)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(gateText()).toBe('Your session ended. Sign in again to keep chatting.'));
    // The reader's conversation is taken off the screen (shared computers); only the gate is left.
    expect(document.getElementById('b4m-transcript')!.children).toHaveLength(1);
    expect(inputDisabled()).toBe(true);
    expect(mints(fetchMock)).toBe(0);
  });

  it('null after a host session clears it and the transcript; null without one changes nothing', async () => {
    const fetchMock = setup(() => sseResponse('hi'));
    type('guest q');
    await idle();
    session(null);
    expect(document.getElementById('b4m-transcript')!.childElementCount).toBeGreaterThan(0);

    session('host-tok');
    session(null);
    expect(document.getElementById('b4m-transcript')!.childElementCount).toBe(0);
    type('q2');
    await idle();
    expect(chatTokens(fetchMock)).toEqual(['Bearer anon', 'Bearer anon']);
    const lastBody = JSON.parse((fetchMock.mock.calls.at(-1)![1] as { body: string }).body);
    expect(lastBody.messages).toEqual([{ role: 'user', content: 'q2' }]);
  });

  it('shows "Sign in to chat." when the key refuses an anonymous session', async () => {
    setup(
      () => sseResponse('hi'),
      () => ({ ok: false, status: 403, json: async () => ({ error: 'sign_in_required' }) })
    );
    type('q');
    await vi.waitFor(() => expect(gateText()).toBe('Sign in to chat.'));
  });

  it('on a signed-in only key asks the reader to sign in up front, and opens once a session arrives', async () => {
    const fetchMock = setup(() => sseResponse('hi'), undefined, { signInRequired: true });
    expect(gateText()).toBe('Sign in to chat.');
    expect(inputDisabled()).toBe(true);
    expect(mints(fetchMock)).toBe(0);

    session('host-tok');
    expect(gateText()).toBeUndefined();
    expect(inputDisabled()).toBe(false);

    session(null);
    expect(gateText()).toBe('Sign in to chat.');
    expect(inputDisabled()).toBe(true);
  });

  it('shows the signed-in reader their saved conversation when the session arrives', async () => {
    const fetchMock = setup(() => sseResponse('hi'), undefined, {}, [
      { role: 'user', content: 'old q' },
      { role: 'assistant', content: 'old a' },
      { role: 'system', content: 'never shown' },
    ]);
    session('host-tok');
    await vi.waitFor(() => expect(document.getElementById('b4m-transcript')!.childElementCount).toBe(2));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/embed/history',
      expect.objectContaining({ headers: { Authorization: 'Bearer host-tok' } })
    );
    expect(lastBubble()).toBe('old a');

    // A second session (a refresh) does not load it again.
    session('host-tok-2');
    expect(fetchMock.mock.calls.filter(c => c[0] === '/api/embed/history')).toHaveLength(1);
  });

  it('formats saved assistant replies but keeps saved user turns plain', async () => {
    setup(() => sseResponse('hi'), undefined, {}, [
      { role: 'user', content: '**q** https://a.example.com' },
      { role: 'assistant', content: '**Top** [story](https://news.example.com/s)' },
    ]);
    session('host-tok');
    await vi.waitFor(() => expect(document.getElementById('b4m-transcript')!.childElementCount).toBe(2));
    const [user, assistant] = [...document.getElementById('b4m-transcript')!.children] as HTMLElement[];
    expect(user!.children).toHaveLength(0);
    expect(assistant!.querySelector('strong')?.textContent).toBe('Top');
    expect(assistant!.querySelector('a')?.getAttribute('href')).toBe('https://news.example.com/s');
  });

  it('loads an empty saved conversation only once, not on every session refresh', async () => {
    const fetchMock = setup(() => sseResponse('hi'));
    session('host-tok');
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(c => c[0] === '/api/embed/history')).toHaveLength(1));
    session('host-tok-2');
    session('host-tok-3');
    await new Promise(r => setTimeout(r, 0));
    expect(fetchMock.mock.calls.filter(c => c[0] === '/api/embed/history')).toHaveLength(1);
  });

  it('asks the host for the next session 30s before expiry once the reader has chatted, and not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    setup(() => sseResponse('hi'));
    const ask = vi.spyOn(hostWindow, 'postMessage').mockImplementation(() => {});
    session(jwtExpiringIn(300));
    await vi.advanceTimersByTimeAsync(290_000);
    expect(ask).not.toHaveBeenCalled();

    session(jwtExpiringIn(300));
    type('q');
    // vi.waitFor also advances fake timers while it polls, so leave margin around the 270s mark.
    await idle();
    await vi.advanceTimersByTimeAsync(255_000);
    expect(ask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ask).toHaveBeenCalledWith({ type: 'b4m:session-refresh' }, HOST);
  });

  it('the Sign in button asks every allowed origin before a session, and only the host origin after', async () => {
    setup(() => sseResponse('hi'), undefined, {
      signInRequired: true,
      allowedOrigins: [HOST, 'https://www.news.example.com'],
    });
    const ask = vi.spyOn(hostWindow, 'postMessage').mockImplementation(() => {});
    (document.getElementById('b4m-sign-in') as HTMLButtonElement).click();
    expect(ask.mock.calls).toEqual([
      [{ type: 'b4m:sign-in' }, HOST],
      [{ type: 'b4m:sign-in' }, 'https://www.news.example.com'],
    ]);

    session('host-tok');
    session(null);
    ask.mockClear();
    // hostOrigin was cleared by the sign-out, so it goes back to every allowed origin.
    (document.getElementById('b4m-sign-in') as HTMLButtonElement).click();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('shows the Sign in button when the host session ends, and it asks only the host origin', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fetchMock = setup(() => unauthorized, undefined, { allowedOrigins: [HOST, 'https://www.news.example.com'] });
    const ask = vi.spyOn(hostWindow, 'postMessage').mockImplementation(() => {});
    session('old');
    type('q');
    await vi.waitFor(() => expect(chatTokens(fetchMock)).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(document.getElementById('b4m-sign-in')).not.toBeNull());
    ask.mockClear();
    (document.getElementById('b4m-sign-in') as HTMLButtonElement).click();
    expect(ask.mock.calls).toEqual([[{ type: 'b4m:sign-in' }, HOST]]);
    session('new');
    expect(document.getElementById('b4m-sign-in')).toBeNull();
    expect(inputDisabled()).toBe(false);
  });

  it('shows the Sign in gate when the chat route (not the mint) answers sign_in_required', async () => {
    let chats = 0;
    const fetchMock = setup(() => {
      chats++;
      return {
        ok: false,
        status: 403,
        headers: { get: () => 'application/json' },
        json: async () => ({ error: 'sign_in_required' }),
      };
    });
    type('q');
    await vi.waitFor(() => expect(gateText()).toBe('Sign in to chat.'));
    expect(lastBubble()).not.toBe('This chat is not available here.');
    expect(inputDisabled()).toBe(true);
    expect(chats).toBe(1);
    expect(mints(fetchMock)).toBe(1);
  });

  it('still shows the generic message for any other 403 from the chat route', async () => {
    setup(() => ({
      ok: false,
      status: 403,
      headers: { get: () => 'application/json' },
      json: async () => ({ error: 'forbidden' }),
    }));
    type('q');
    await idle();
    expect(lastBubble()).toBe('This chat is not available here.');
    expect(gateText()).toBeUndefined();
  });

  it.each([
    ['a signed-in reader', true, 'You are out of Bike4Mind credits. Add credits in Bike4Mind to keep chatting.'],
    ['a guest', false, 'The assistant is temporarily unavailable.'],
  ])('on insufficient_credits, tells %s the right thing', async (_label, signedIn, text) => {
    setup(() => ({
      ok: false,
      status: 422,
      headers: { get: () => 'application/json' },
      json: async () => ({ error: 'insufficient_credits' }),
    }));
    if (signedIn) session('host-tok');
    type('q');
    await idle();
    expect(lastBubble()).toBe(text);
  });
});

describe('embed widget runtime - assistant reply formatting', () => {
  async function reply(text: string): Promise<HTMLElement> {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/embed/session'
          ? { ok: true, status: 200, json: async () => ({ session_token: 'tok' }) }
          : sseResponse(text)
      )
    );
    mountWidget();
    type('hi');
    let bubble: HTMLElement | null = null;
    await vi.waitFor(() => {
      bubble = document.querySelector('.b4m-msg-assistant');
      expect(bubble).not.toBeNull();
      expect((document.getElementById('b4m-input') as HTMLTextAreaElement).disabled).toBe(false);
    });
    return bubble!;
  }

  it('turns markdown and bare https links into new-tab anchors with noopener', async () => {
    const bubble = await reply('See [the story](https://news.example.com/a?b=1) or https://news.example.com/c.');
    const links = [...bubble.querySelectorAll('a')];
    expect(links.map(a => [a.textContent, a.getAttribute('href'), a.target, a.rel])).toEqual([
      ['the story', 'https://news.example.com/a?b=1', '_blank', 'noopener noreferrer'],
      ['https://news.example.com/c', 'https://news.example.com/c', '_blank', 'noopener noreferrer'],
    ]);
    expect(bubble.textContent).toBe('See the story or https://news.example.com/c.');
  });

  it('keeps balanced brackets inside a link and leaves a closing bracket after it', async () => {
    const bubble = await reply('[A](https://w.example.com/A_(b)) and (see https://w.example.com/B_(c)).');
    expect([...bubble.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual([
      'https://w.example.com/A_(b)',
      'https://w.example.com/B_(c)',
    ]);
    expect(bubble.textContent).toBe('A and (see https://w.example.com/B_(c)).');
  });

  it('keeps javascript: and data: links as plain text', async () => {
    const bubble = await reply('[click](javascript:alert(1)) and [img](data:text/html,hi)');
    expect(bubble.querySelector('a')).toBeNull();
    expect(bubble.textContent).toContain('javascript:alert');
    expect(bubble.textContent).toContain('data:text/html,hi');
  });

  it('renders bold and bullet lists, and never parses reply text as HTML', async () => {
    const bubble = await reply('**Top stories**\n- one <img src=x onerror=alert(1)>\n* two');
    expect(bubble.querySelector('strong')?.textContent).toBe('Top stories');
    expect([...bubble.querySelectorAll('li')].map(li => li.textContent)).toEqual([
      'one <img src=x onerror=alert(1)>',
      'two',
    ]);
    expect(bubble.querySelector('img')).toBeNull();
  });

  it('user bubbles stay plain text', async () => {
    await reply('ok');
    const user = document.querySelector('.b4m-msg-user')!;
    expect(user.textContent).toBe('hi');
    expect(user.children).toHaveLength(0);
  });
});
