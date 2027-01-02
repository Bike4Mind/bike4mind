// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TownChord, TownLiveEvent, TownOffer, TownPrepared, TownResponse } from '@shared/town';
import { FOCUS_TIMEOUT_MS, SNAPSHOT_INTERVAL_MS, type TownFocus } from './TownFrame';
import { TOWN_READY_TIMEOUT_MS, TownPlace } from './TownPlace';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= (() => ({
  matches: false,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
})) as unknown as typeof window.matchMedia;

const page = { origin: 'b4m-town://account.app', viewId: 'current-view' };

let pushLive: (viewId: string, event: TownLiveEvent) => void;
let pushChord: (chord: TownChord) => void;
const api = {
  availability: vi.fn(async () => 'available' as const),
  prepare: vi.fn(async (): Promise<TownPrepared> => ({ ok: true, page })),
  download: vi.fn(async (_offerId: string): Promise<TownPrepared> => ({ ok: true, page })),
  request: vi.fn(async (): Promise<TownResponse> => ({ ok: true, status: 200, data: [1] })),
  portrait: vi.fn(async (): Promise<string | null> => 'data:image/png;base64,AA=='),
  openExternal: vi.fn(async () => undefined),
  setVisible: vi.fn(async () => undefined),
  onLive: (listener: typeof pushLive) => {
    pushLive = listener;
    return () => undefined;
  },
  onChord: (listener: typeof pushChord) => {
    pushChord = listener;
    return () => undefined;
  },
};
const SESSION = { id: 's1', title: 'One', project: 'app', state: 'working' as const };
const CHAT = { id: 'c1', title: 'Talk' };
const ARTIFACT = { id: 'a1', title: 'Page', type: 'html', sessionId: null };
const onOpenSession = vi.fn();
const onOpenArtifact = vi.fn();
const onOpenConnectors = vi.fn();
const onDecline = vi.fn();
const onFocused = vi.fn();

let host: HTMLElement;
let root: Root;
let posted: ReturnType<typeof vi.fn>;
let activation: { isActive: boolean };

const find = (testId: string) => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const frame = () => find('town-frame') as HTMLIFrameElement | null;
const messages = (kind: string) =>
  posted.mock.calls.map(([message]) => message as { kind: string }).filter(message => message.kind === kind);

async function render(props: Partial<ComponentProps<typeof TownPlace>> = {}) {
  await act(async () =>
    root.render(
      <CssVarsProvider>
        <TownPlace
          api={api}
          user={{ id: 'u1', name: 'Sam', isAdmin: false }}
          sessions={[SESSION]}
          chats={[CHAT]}
          artifacts={[ARTIFACT]}
          active
          onOpenSession={onOpenSession}
          onOpenArtifact={onOpenArtifact}
          onOpenConnectors={onOpenConnectors}
          onDecline={onDecline}
          focus={null}
          onFocused={onFocused}
          {...props}
        />
      </CssVarsProvider>
    )
  );
}

async function say(data: unknown, from: { origin?: string; source?: Window | null } = {}) {
  const event = new MessageEvent('message', {
    data,
    origin: from.origin ?? page.origin,
    source: from.source === undefined ? frame()!.contentWindow : from.source,
  });
  await act(async () => void window.dispatchEvent(event));
}

async function ready() {
  posted = vi.fn();
  frame()!.contentWindow!.postMessage = posted as typeof window.postMessage;
  await say({ town: 1, kind: 'ready' });
  await act(async () => void vi.advanceTimersByTime(0));
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  activation = { isActive: true };
  Object.defineProperty(navigator, 'userActivation', { configurable: true, get: () => activation });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe('the frame', () => {
  it('is sealed to the grants it needs', async () => {
    await render();
    expect(frame()!.getAttribute('src')).toBe(`${page.origin}/`);
    expect(frame()!.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms');
    expect(frame()!.getAttribute('allow')).toBe('clipboard-write; autoplay');
  });

  it('gets the account, the look and the three lists once it is ready, addressed to its origin', async () => {
    await render();
    expect(find('town-loading')).not.toBeNull();
    await ready();
    expect(find('town-loading')).toBeNull();
    expect(messages('init')).toEqual([
      {
        town: 1,
        kind: 'init',
        user: { id: 'u1', name: 'Sam', isAdmin: false },
        theme: 'light',
        reducedMotion: false,
        visible: true,
      },
    ]);
    expect(messages('sessions')).toEqual([{ town: 1, kind: 'sessions', sessions: [SESSION] }]);
    expect(messages('chats')).toEqual([{ town: 1, kind: 'chats', chats: [CHAT] }]);
    expect(messages('artifacts')).toEqual([{ town: 1, kind: 'artifacts', artifacts: [ARTIFACT] }]);
    for (const [, target] of posted.mock.calls) expect(target).toBe(page.origin);
  });
});

describe('keyboard focus', () => {
  const put = (html: string) => {
    const box = document.createElement('div');
    box.innerHTML = html;
    host.before(box);
    const control = box.querySelector<HTMLElement>('input, button')!;
    control.focus();
    return { control, remove: () => box.remove() };
  };

  it('goes to the page once it is ready, and again on each return', async () => {
    const rail = put('<button>Town</button>');
    await render();
    expect(document.activeElement).toBe(rail.control);
    await ready();
    expect(document.activeElement).toBe(frame());
    await render({ active: false });
    rail.control.focus();
    await render({ active: false, sessions: [] });
    expect(document.activeElement).toBe(rail.control);
    await render();
    expect(document.activeElement).toBe(frame());
    rail.remove();
  });

  it('is not taken again while the user stays', async () => {
    const rail = put('<button>Town</button>');
    await render();
    await ready();
    rail.control.focus();
    await render({ sessions: [] });
    await say({ town: 1, kind: 'ready' });
    expect(document.activeElement).toBe(rail.control);
    rail.remove();
  });

  it('is not taken by a page that gets ready after the user has left', async () => {
    const rail = put('<button>Chat</button>');
    await render({ active: false });
    await ready();
    expect(document.activeElement).toBe(rail.control);
    rail.remove();
  });

  it.each([
    ['a text field', '<input />'],
    ['a menu', '<div role="menu"><button>Rename</button></div>'],
    ['a dialog', '<div role="dialog"><button>OK</button></div>'],
    ['a button behind a modal dialog', '<button>Town</button><div aria-modal="true"></div>'],
  ])('is not taken from %s', async (_what, html) => {
    const other = put(html);
    await render();
    await ready();
    expect(document.activeElement).toBe(other.control);
    other.remove();
  });

  it('is not taken once the user has moved on while the page was loading', async () => {
    const rail = put('<button>Town</button>');
    await render();
    const other = put('<button>Files</button>');
    await ready();
    expect(document.activeElement).toBe(other.control);
    // Leaving and coming back is asking for the Town again.
    await render({ active: false });
    await render();
    expect(document.activeElement).toBe(frame());
    other.remove();
    rail.remove();
  });

  it('is taken when the menu item that led here has closed', async () => {
    const item = put('<button>Show in Town</button>');
    await render();
    const opener = put('<button>Menu</button>');
    item.remove();
    opener.control.focus();
    await ready();
    expect(document.activeElement).toBe(frame());
    opener.remove();
  });

  it('is taken from a text field that is no longer on screen', async () => {
    const field = put('<input />');
    field.control.checkVisibility = () => false;
    await render();
    await ready();
    expect(document.activeElement).toBe(frame());
    field.remove();
  });
});

describe('messages', () => {
  it('answers a request from the frame under its id', async () => {
    await render();
    await ready();
    await say({ town: 1, kind: 'request', id: 'r1', method: 'GET', path: '/api/agents' });
    expect(api.request).toHaveBeenCalledExactlyOnceWith(page.viewId, { method: 'GET', path: '/api/agents' });
    expect(messages('response')).toEqual([{ town: 1, kind: 'response', id: 'r1', ok: true, status: 200, data: [1] }]);
  });

  it('ignores another origin, another window, no window and another shape', async () => {
    await render();
    await ready();
    const request = { town: 1, kind: 'request', id: 'r1', method: 'GET', path: '/api/agents' };
    await say(request, { origin: 'https://example.com' });
    await say(request, { origin: 'null' });
    await say(request, { source: window });
    await say(request, { source: null });
    await say({ ...request, town: 2 });
    await say({ ...request, kind: 'other' });
    await say('ready');
    expect(api.request).not.toHaveBeenCalled();
  });

  it('opens only a session it was shown, and only while the user is acting', async () => {
    await render();
    await ready();
    await say({ town: 1, kind: 'open-session', sessionId: 'other' });
    activation.isActive = false;
    await say({ town: 1, kind: 'open-session', sessionId: 's1' });
    await say({ town: 1, kind: 'open-external', url: 'https://example.com/' });
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(api.openExternal).not.toHaveBeenCalled();
    activation.isActive = true;
    await say({ town: 1, kind: 'open-session', sessionId: 's1' });
    await say({ town: 1, kind: 'open-external', url: 'https://example.com/' });
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith('s1');
    expect(api.openExternal).toHaveBeenCalledExactlyOnceWith(page.viewId, 'https://example.com/');
  });

  it('opens a chat or an artifact it was shown, each by its own kind, and only while the user is acting', async () => {
    await render();
    await ready();
    await say({ town: 1, kind: 'open-artifact', artifactId: 'other' });
    await say({ town: 1, kind: 'open-artifact', artifactId: 'c1' });
    await say({ town: 1, kind: 'open-session', sessionId: 'a1' });
    activation.isActive = false;
    await say({ town: 1, kind: 'open-artifact', artifactId: 'a1' });
    await say({ town: 1, kind: 'open-session', sessionId: 'c1' });
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onOpenArtifact).not.toHaveBeenCalled();
    activation.isActive = true;
    await say({ town: 1, kind: 'open-artifact', artifactId: 'a1' });
    await say({ town: 1, kind: 'open-session', sessionId: 'c1' });
    expect(onOpenArtifact).toHaveBeenCalledExactlyOnceWith('a1');
    expect(onOpenSession).toHaveBeenCalledExactlyOnceWith('c1');
    await render({ artifacts: [], chats: [] });
    await say({ town: 1, kind: 'open-artifact', artifactId: 'a1' });
    await say({ town: 1, kind: 'open-session', sessionId: 'c1' });
    expect(onOpenArtifact).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenCalledTimes(1);
  });

  it('answers every portrait request under its id, without a picture when there is none', async () => {
    await render();
    await ready();
    await say({ town: 1, kind: 'portrait', id: 'p1', login: 'sam' });
    api.portrait.mockResolvedValueOnce(null);
    await say({ town: 1, kind: 'portrait', id: 'p2', login: 'not a login' });
    api.portrait.mockRejectedValueOnce(new Error('gone'));
    await say({ town: 1, kind: 'portrait', id: 'p3', login: 'kim' });
    expect(api.portrait).toHaveBeenNthCalledWith(1, page.viewId, 'sam');
    expect(messages('portrait')).toEqual([
      { town: 1, kind: 'portrait', id: 'p1', dataUrl: 'data:image/png;base64,AA==' },
      { town: 1, kind: 'portrait', id: 'p2' },
      { town: 1, kind: 'portrait', id: 'p3' },
    ]);
  });

  it('drops a picture asked for by a page that has since reloaded', async () => {
    await render();
    await ready();
    let arrive = (_picture: string) => {};
    api.portrait.mockReturnValueOnce(new Promise(resolve => (arrive = resolve)));
    await say({ town: 1, kind: 'portrait', id: 'p1', login: 'sam' });
    await say({ town: 1, kind: 'ready' });
    await act(async () => arrive('data:image/png;base64,AA=='));
    expect(messages('portrait')).toEqual([]);
  });

  it('opens nothing while out of sight, nor what the page has yet to be sent', async () => {
    const open = async () => {
      await say({ town: 1, kind: 'open-session', sessionId: 's1' });
      await say({ town: 1, kind: 'open-session', sessionId: 'c1' });
      await say({ town: 1, kind: 'open-artifact', artifactId: 'a1' });
    };
    await render();
    await ready();
    await render({ active: false });
    await open();
    await render({ sessions: [], chats: [], artifacts: [] });
    await ready();
    await render();
    await open();
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onOpenArtifact).not.toHaveBeenCalled();
    await act(async () => void vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS));
    await open();
    expect(onOpenSession.mock.calls).toEqual([['s1'], ['c1']]);
    expect(onOpenArtifact).toHaveBeenCalledExactlyOnceWith('a1');
  });

  it('opens the connectors only for a click in the page while it is on screen', async () => {
    const ask = () => say({ town: 1, kind: 'open-connectors' });
    await render();
    await ready();
    activation = { isActive: false };
    await ask();
    activation = { isActive: true };
    await render({ active: false });
    await ask();
    await render();
    await say({ town: 1, kind: 'open-connectors' }, { origin: 'b4m-town://other.app' });
    await say({ town: 1, kind: 'open-connectors' }, { source: window });
    expect(onOpenConnectors).not.toHaveBeenCalled();
    await ask();
    expect(onOpenConnectors).toHaveBeenCalledExactlyOnceWith();
  });

  it('opens nothing for a page that reloaded, until it is sent the lists again', async () => {
    await render();
    await ready();
    const open = async () => {
      await say({ town: 1, kind: 'open-session', sessionId: 's1' });
      await say({ town: 1, kind: 'open-session', sessionId: 'c1' });
      await say({ town: 1, kind: 'open-artifact', artifactId: 'a1' });
    };
    await say({ town: 1, kind: 'ready' });
    await open();
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(onOpenArtifact).not.toHaveBeenCalled();
    await act(async () => void vi.advanceTimersByTime(0));
    await open();
    expect(onOpenSession).toHaveBeenCalledTimes(2);
    expect(onOpenArtifact).toHaveBeenCalledTimes(1);
  });

  it('passes realtime events on, and plays a chord back on the shell window', async () => {
    await render();
    await ready();
    act(() => pushLive('previous-view', { kind: 'ws-state', connected: true }));
    expect(messages('ws-state')).toEqual([]);
    act(() => pushLive(page.viewId, { kind: 'ws', action: 'tavern_example', message: { a: 1 } }));
    expect(messages('ws')).toEqual([{ town: 1, kind: 'ws', action: 'tavern_example', message: { a: 1 } }]);
    const onKey = vi.fn();
    window.addEventListener('keydown', onKey);
    act(() => pushChord({ code: 'Digit1', key: '1', metaKey: true, ctrlKey: false, altKey: false }));
    window.removeEventListener('keydown', onKey);
    expect(onKey.mock.calls[0][0]).toMatchObject({ code: 'Digit1', metaKey: true });
  });
});

describe('snapshots and visibility', () => {
  it('sends a changed snapshot at most once per interval, the last one winning, and skips an equal one', async () => {
    await render();
    await ready();
    await render({ sessions: [{ ...SESSION }] });
    await render({ sessions: [{ ...SESSION, title: 'Two' }] });
    await render({ sessions: [{ ...SESSION, title: 'Three' }] });
    expect(messages('sessions')).toHaveLength(1);
    await act(async () => void vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS));
    expect(messages('sessions').slice(1)).toEqual([
      { town: 1, kind: 'sessions', sessions: [{ ...SESSION, title: 'Three' }] },
    ]);
  });

  it('pauses the page and its realtime feed when another place is shown, without reloading it', async () => {
    await render();
    await ready();
    const before = frame();
    expect(api.setVisible).toHaveBeenLastCalledWith(page.viewId, true);
    await render({ active: false });
    expect(messages('visible').at(-1)).toMatchObject({ visible: false });
    expect(api.setVisible).toHaveBeenLastCalledWith(page.viewId, false);
    await render();
    expect(messages('visible').at(-1)).toMatchObject({ visible: true });
    expect(frame()).toBe(before);
    expect(api.prepare).toHaveBeenCalledTimes(1);
  });
});

describe('showing one thing', () => {
  const on = (id: string, target: TownFocus['target']): TownFocus => ({ id, target });
  const session = on('f1', { type: 'session', id: 's1' });

  it('asks only once the page is ready and holds the target, and passes the answer on', async () => {
    await render({ focus: session });
    expect(onFocused).not.toHaveBeenCalled();
    await ready();
    const kinds = posted.mock.calls.map(([message]) => (message as { kind: string }).kind);
    expect(kinds.indexOf('focus')).toBeGreaterThan(kinds.indexOf('sessions'));
    expect(messages('focus')).toEqual([{ town: 1, kind: 'focus', id: 'f1', target: { type: 'session', id: 's1' } }]);
    for (const sessions of [[], [{ ...SESSION, title: 'Two' }]]) {
      await render({ focus: session, sessions });
      await act(async () => void vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS));
    }
    expect(messages('sessions')).toHaveLength(3);
    expect(messages('focus')).toHaveLength(1);
    await say({ town: 1, kind: 'focused', id: 'f1', found: true });
    expect(onFocused).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('waits for a list that brings the target, by its own kind', async () => {
    await render();
    await ready();
    const late = on('f2', { type: 'chat', id: 'c9' });
    await render({ focus: late, sessions: [{ ...SESSION, id: 'c9' }] });
    await act(async () => void vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS));
    expect(messages('focus')).toHaveLength(0);
    await render({ focus: late, chats: [CHAT, { id: 'c9', title: 'Late' }] });
    await act(async () => void vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS));
    expect(messages('focus')).toMatchObject([{ id: 'f2', target: { type: 'chat', id: 'c9' } }]);
    expect(messages('chats').at(-1)).toMatchObject({ chats: [{ id: 'c1' }, { id: 'c9' }] });
  });

  it('drops an earlier one for a later one, and an answer nobody waits for', async () => {
    await render({ focus: session });
    await ready();
    await render({ focus: on('f2', { type: 'artifact', id: 'a1' }) });
    await say({ town: 1, kind: 'focused', id: 'f1', found: false });
    expect(onFocused).not.toHaveBeenCalled();
    expect(messages('focus')).toMatchObject([{ id: 'f1' }, { id: 'f2', target: { type: 'artifact', id: 'a1' } }]);
    await say({ town: 1, kind: 'focused', id: 'f2', found: false });
    expect(onFocused).toHaveBeenCalledExactlyOnceWith(false);
    await render();
    await say({ town: 1, kind: 'focused', id: 'f2', found: true });
    expect(onFocused).toHaveBeenCalledTimes(1);
  });

  it('waits for a page still drawing itself', async () => {
    await render({ focus: session });
    await ready();
    await act(async () => void vi.advanceTimersByTime(8_000));
    await say({ town: 1, kind: 'focused', id: 'f1', found: true });
    expect(onFocused).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('gives up on a page that does not answer', async () => {
    await render({ focus: session });
    await ready();
    await act(async () => void vi.advanceTimersByTime(FOCUS_TIMEOUT_MS - 1));
    expect(onFocused).not.toHaveBeenCalled();
    await act(async () => void vi.advanceTimersByTime(1));
    expect(onFocused).toHaveBeenCalledExactlyOnceWith(false);
  });
});

describe('before a download', () => {
  const offer = { id: 'first', server: 'app.example.test', bytes: 12_000_000 };
  const other = { ...offer, id: 'second', bytes: 3_000_000 };
  const click = (testId: string) => act(async () => find(testId)!.click());

  it('asks the first time, saying what it is, where it comes from and how big it is', async () => {
    api.prepare.mockResolvedValueOnce({ ok: false, kind: 'ask', offer });
    await render();
    const asked = find('town-ask')!.textContent;
    for (const part of ['code that runs inside this app', offer.server, '12 MB']) expect(asked).toContain(part);
    expect(frame()).toBeNull();
    expect(api.download).not.toHaveBeenCalled();
    await click('town-download-btn');
    expect(api.download).toHaveBeenCalledExactlyOnceWith('first');
    expect(frame()).not.toBeNull();
  });

  it('downloads nothing when declined, and can still be agreed to later', async () => {
    api.prepare.mockResolvedValueOnce({ ok: false, kind: 'ask', offer });
    await render();
    await click('town-decline-btn');
    expect(onDecline).toHaveBeenCalledOnce();
    expect(api.download).not.toHaveBeenCalled();
    await render({ active: false });
    await render();
    expect(find('town-download-btn')).not.toBeNull();
  });

  it('asks again when the page changed before the answer', async () => {
    api.prepare.mockResolvedValueOnce({ ok: false, kind: 'ask', offer });
    api.download.mockResolvedValueOnce({ ok: false, kind: 'ask', offer: other });
    await render();
    await click('town-download-btn');
    expect(find('town-ask')!.textContent).toContain('changed on the server');
    expect(find('town-ask')!.textContent).toContain('3 MB');
    expect(frame()).toBeNull();
    await click('town-download-btn');
    expect(api.download).toHaveBeenLastCalledWith('second');
  });

  it('offers a new version over the page on disk, which stays until the new one has arrived', async () => {
    api.prepare.mockResolvedValueOnce({ ok: true, page, update: offer });
    await render();
    await ready();
    const before = frame();
    expect(find('town-update')!.textContent).toContain('12 MB');
    expect(api.download).not.toHaveBeenCalled();
    let arrive = (_prepared: TownPrepared) => {};
    api.download.mockReturnValueOnce(new Promise(resolve => (arrive = resolve)));
    await click('town-update-btn');
    expect(frame()).toBe(before);
    expect(find('town-update-btn')).toBeNull();
    await act(async () => arrive({ ok: true, page }));
    expect(find('town-update')).toBeNull();
    expect(frame()).not.toBeNull();
    expect(frame()).not.toBe(before);
  });

  it('offers a declined version once, and the next one again', async () => {
    const reopen = async (update: TownOffer) => {
      act(() => root.unmount());
      root = createRoot(host);
      api.prepare.mockResolvedValueOnce({ ok: true, page, update });
      await render();
    };
    await reopen({ ...offer, id: 'put-off' });
    await click('town-update-dismiss-btn');
    await reopen({ ...offer, id: 'put-off' });
    expect(frame()).not.toBeNull();
    expect(find('town-update')).toBeNull();
    await reopen({ ...offer, id: 'after-that' });
    expect(find('town-update')).not.toBeNull();
  });

  it('keeps the page on screen when the new version is put off, fails or changes again', async () => {
    api.prepare.mockResolvedValueOnce({ ok: true, page, update: offer });
    await render();
    await ready();
    const before = frame();
    api.download.mockResolvedValueOnce({ ok: false, kind: 'failed', error: 'No connection.' });
    await click('town-update-btn');
    expect(find('town-update')!.textContent).toContain('did not finish');
    api.download.mockResolvedValueOnce({ ok: true, page, update: other });
    await click('town-update-btn');
    expect(find('town-update')!.textContent).toContain('3 MB');
    await click('town-update-dismiss-btn');
    expect(find('town-update')).toBeNull();
    expect(frame()).toBe(before);
    expect(api.download).toHaveBeenCalledTimes(2);
  });
});

describe('when it cannot open', () => {
  it('offers Retry after a failure and after a page that never says it is ready', async () => {
    api.prepare.mockResolvedValueOnce({ ok: false, kind: 'failed', error: 'No connection.' });
    await render();
    expect(find('town-failed')?.textContent).toContain('No connection.');
    await act(async () => find('town-retry-btn')!.click());
    expect(frame()).not.toBeNull();
    await act(async () => void vi.advanceTimersByTime(TOWN_READY_TIMEOUT_MS));
    expect(find('town-failed')).not.toBeNull();
    expect(frame()).toBeNull();
  });

  it('says it needs an update, with nothing to retry', async () => {
    api.prepare.mockResolvedValueOnce({ ok: false, kind: 'needs-update', error: 'Newer version.' });
    await render();
    expect(find('town-needs-update')).not.toBeNull();
    expect(find('town-retry-btn')).toBeNull();
  });

  it('does not open a frame when the sign-in has ended', async () => {
    api.prepare.mockResolvedValueOnce({ ok: false, kind: 'signed-out', error: 'Sign in again.' });
    await render();
    expect(find('town-signed-out')).not.toBeNull();
    expect(frame()).toBeNull();
  });
});
