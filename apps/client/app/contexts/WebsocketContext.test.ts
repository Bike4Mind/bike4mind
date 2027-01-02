import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, act } from '@testing-library/react';

// vitest.setup.ts globally mocks this module (to avoid a real WS layer in component tests
// that transitively import the provider) - unmock it here so this file tests the real
// exported pure function AND the real provider.
vi.unmock('@/app/contexts/WebsocketContext');

// Shared, hoisted so the vi.mock factories below can reference them.
const h = vi.hoisted(() => ({
  capturedOptions: { current: null as unknown as Record<string, (arg: unknown) => void> },
  capturedUrls: [] as (string | (() => Promise<string>) | null)[],
  capturedUrl: { current: null as unknown as string | (() => Promise<string>) | null },
  readyState: 1 as number, // ReadyState.OPEN
  probeIdentity: vi.fn(),
  queryClient: { invalidateQueries: vi.fn() },
  sendMessage: vi.fn(),
  sendJsonMessage: vi.fn(),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  refreshSession: vi.fn(),
  accessTokenState: { accessToken: 'tok' as string | null, mfaPending: false, impersonating: false, expired: false },
}));

// Capture the url + options react-use-websocket is called with on every render (esp.
// onOpen/onClose, whether url dips to null - the reconnect-pulse signal - and the per-connect
// url getter) and return a stable stub instead of opening a real socket.
vi.mock('react-use-websocket', () => ({
  ReadyState: { UNINSTANTIATED: -1, CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 },
  useBaseWebsocket: (url: string | (() => Promise<string>) | null, options: Record<string, (arg: unknown) => void>) => {
    h.capturedUrl.current = url;
    h.capturedOptions.current = options;
    h.capturedUrls.push(url);
    return {
      sendJsonMessage: h.sendJsonMessage,
      sendMessage: h.sendMessage,
      readyState: h.readyState,
      lastJsonMessage: null,
    };
  },
}));

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQueryClient: () => h.queryClient,
}));

// The close-probe and the refocus reconnect-pulse both funnel through this shared,
// single-flight helper (tested on its own in sessionBootstrap.test.ts) - mocked here so
// this file tests only WebsocketContext's own wiring, not probeIdentity's internals.
vi.mock('@client/app/utils/sessionBootstrap', () => ({
  probeIdentity: h.probeIdentity,
}));

vi.mock('@client/app/utils/refreshCoordinator', () => ({
  refreshSession: h.refreshSession,
}));

// isPublicPath treats only /login as public.
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: h.apiGet, post: h.apiPost },
  isPublicPath: (p: string) => p === '/login',
}));

// useAccessToken is both a selector hook and a store with getState().
vi.mock('@client/app/hooks/useAccessToken', () => {
  const useAccessToken = ((selector: (s: typeof h.accessTokenState) => unknown) =>
    selector(h.accessTokenState)) as unknown as {
    (selector: (s: typeof h.accessTokenState) => unknown): unknown;
    getState: () => typeof h.accessTokenState;
  };
  useAccessToken.getState = () => h.accessTokenState;
  return { useAccessToken };
});

import {
  LIVENESS_PROBE_TIMEOUT_MS,
  RESUBSCRIBE_JITTER_MS,
  SLEEP_CHECK_INTERVAL_MS,
  SLEEP_GAP_THRESHOLD_MS,
  shouldProbeOnFailedWsConnect,
  useWebsocket,
  WebsocketProvider,
} from './WebsocketContext';
import { WS_CHUNK_TTL_MS } from '@client/app/utils/wsChunkReassembler';
import { REAUTH_LEAD_MAX_MS, REAUTH_LEAD_MIN_MS } from '@client/app/utils/wsReauthScheduler';

const base = { openedThisAttempt: false, accessToken: 'tok', mfaPending: false, pathname: '/new' };

describe('WebsocketProvider - impersonation', () => {
  afterEach(() => {
    h.accessTokenState.impersonating = false;
  });

  it('disconnects while impersonating and resumes on return to the admin', () => {
    h.accessTokenState.accessToken = 'tok';
    h.accessTokenState.impersonating = true;
    const element = React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div'));
    const rendered = render(element);
    expect(h.capturedUrl.current).toBeNull();

    h.accessTokenState.impersonating = false;
    rendered.rerender(React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div')));
    expect(typeof h.capturedUrl.current).toBe('function');
  });
});

const stubVisibility = (state: DocumentVisibilityState) =>
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });

describe('shouldProbeOnFailedWsConnect - WS connect-failure auth probe gate (Part 2, reuses Fix B)', () => {
  it('probes on a failed connect ATTEMPT while holding a token', () => {
    expect(shouldProbeOnFailedWsConnect(base)).toBe(true);
  });

  it('does not probe when the connection had opened (an established connection dropping is not an auth signal)', () => {
    expect(shouldProbeOnFailedWsConnect({ ...base, openedThisAttempt: true })).toBe(false);
  });

  it('does not probe when there is no access token (logged-out tab)', () => {
    expect(shouldProbeOnFailedWsConnect({ ...base, accessToken: null })).toBe(false);
  });

  it('does not probe during mfaPending (no refresh token by design - mirrors ApiContext)', () => {
    expect(shouldProbeOnFailedWsConnect({ ...base, mfaPending: true })).toBe(false);
  });

  it('does not probe on a public path', () => {
    expect(shouldProbeOnFailedWsConnect({ ...base, pathname: '/login' })).toBe(false);
  });
});

describe('WebsocketProvider - onClose auth-probe wiring', () => {
  beforeEach(() => {
    h.probeIdentity.mockReset();
    h.probeIdentity.mockResolvedValue(undefined);
    h.capturedOptions.current = null as unknown as Record<string, (arg: unknown) => void>;
    h.capturedUrls = [];
    h.readyState = 1;
    h.accessTokenState.accessToken = 'tok';
    h.accessTokenState.mfaPending = false;
    stubVisibility('visible');
  });

  const mount = () => {
    render(React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div')));
    return h.capturedOptions.current;
  };

  it('fires probeIdentity with the shared query client on a failed connect attempt', async () => {
    const opts = mount();
    await act(async () => {
      opts.onClose({ code: 1006, reason: '' });
    });
    expect(h.probeIdentity).toHaveBeenCalledTimes(1);
    expect(h.probeIdentity).toHaveBeenCalledWith(h.queryClient);
  });

  it('does not probe when the connection had opened this attempt (a drop is not an auth signal)', async () => {
    const opts = mount();
    await act(async () => {
      opts.onOpen({});
      opts.onClose({ code: 1006 });
    });
    expect(h.probeIdentity).not.toHaveBeenCalled();
  });

  it("fires again on a later failed attempt (dedup across a burst is probeIdentity's own job, tested separately)", async () => {
    const opts = mount();
    await act(async () => {
      opts.onClose({ code: 1006 });
    });
    await act(async () => {
      opts.onClose({ code: 1006 });
    });
    expect(h.probeIdentity).toHaveBeenCalledTimes(2);
  });
});

describe('WebsocketProvider - reconnect budget option', () => {
  beforeEach(() => {
    h.capturedOptions.current = null as unknown as Record<string, (arg: unknown) => void>;
    h.capturedUrls = [];
    h.readyState = 1;
    h.accessTokenState.accessToken = 'tok';
    h.accessTokenState.mfaPending = false;
    stubVisibility('visible');
  });

  it('passes reconnectAttempts explicitly, so onReconnectStop logs the real limit instead of undefined', () => {
    render(React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div')));
    expect((h.capturedOptions.current as unknown as { reconnectAttempts: number }).reconnectAttempts).toBe(20);
  });
});

describe('WebsocketProvider - refocus reconnect pulse', () => {
  beforeEach(() => {
    h.probeIdentity.mockReset();
    h.probeIdentity.mockResolvedValue(undefined);
    h.capturedOptions.current = null as unknown as Record<string, (arg: unknown) => void>;
    h.capturedUrls = [];
    h.readyState = 1;
    h.accessTokenState.accessToken = 'tok';
    h.accessTokenState.mfaPending = false;
    stubVisibility('visible');
  });

  const mount = () => {
    render(React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div')));
    return h.capturedOptions.current;
  };

  it('pulses the url to null and back on refocus once the reconnect budget is exhausted', async () => {
    const opts = mount();
    await act(async () => {
      opts.onReconnectStop(20); // the budget genuinely ran out - no pending backoff timer left
    });
    h.capturedUrls = [];

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // The pulse dips the url to null for one commit (resetting react-use-websocket's own
    // reconnectCount) then straight back to the per-connect ticket-url getter, so both the
    // null and the getter appear in the sequence.
    expect(h.capturedUrls).toContain(null);
    expect(typeof h.capturedUrls[h.capturedUrls.length - 1]).toBe('function');
  });

  it('does not pulse on refocus while still mid-backoff (budget not yet exhausted)', async () => {
    mount(); // no onReconnectStop - a reconnect attempt may still be pending its own backoff
    h.capturedUrls = [];

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(h.capturedUrls).not.toContain(null);
  });

  it('does not pulse on refocus when the socket is open', async () => {
    const opts = mount();
    await act(async () => {
      opts.onOpen({});
    });
    h.capturedUrls = [];

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(h.capturedUrls).not.toContain(null);
  });

  it('a successful reconnect clears the exhausted flag, so a later refocus does not pulse again', async () => {
    const opts = mount();
    await act(async () => {
      opts.onReconnectStop(20);
      opts.onOpen({});
    });
    h.capturedUrls = [];

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(h.capturedUrls).not.toContain(null);
  });

  it('does not pulse when the tab is backgrounded (only a return to visible should)', async () => {
    const opts = mount();
    await act(async () => {
      opts.onReconnectStop(20);
    });
    h.capturedUrls = [];
    stubVisibility('hidden');

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(h.capturedUrls).not.toContain(null);
  });
});

describe('WebsocketProvider - reconnect recovery on a token change (no focus event needed)', () => {
  beforeEach(() => {
    h.probeIdentity.mockReset();
    h.probeIdentity.mockResolvedValue(undefined);
    h.capturedOptions.current = null as unknown as Record<string, (arg: unknown) => void>;
    h.capturedUrls = [];
    h.readyState = 1;
    h.accessTokenState.accessToken = 'tok';
    h.accessTokenState.mfaPending = false;
    stubVisibility('visible');
  });

  // A tab that never blurs never sends the visibilitychange/focus event the pulse above
  // relies on - a token refresh (from ANY path: the exhausting attempt's own onClose probe,
  // scheduleSessionRevalidation's timer, a reactive 401 refresh) is the only signal such a tab
  // can produce. This covers the FP-1 fix: once the reconnect budget is exhausted, a token
  // change alone must still reset it.
  it('pulses the reconnect budget when the access token changes after exhaustion, with zero focus events', async () => {
    const rendered = render(
      React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div'))
    );
    const opts = h.capturedOptions.current;
    await act(async () => {
      opts.onReconnectStop(20);
    });
    h.capturedUrls = [];

    h.accessTokenState.accessToken = 'tok-2';
    await act(async () => {
      rendered.rerender(
        React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div'))
      );
    });

    // The pulse dips the url to null for one commit (resetting react-use-websocket's own
    // reconnectCount) then straight back to the ticket-url getter. The fresh token now rides the
    // single-use ticket the getter mints on the reconnect (authed by the current session), not a
    // token queryParam, so there is no token in the URL to assert here.
    expect(h.capturedUrls).toContain(null);
    expect(typeof h.capturedUrls[h.capturedUrls.length - 1]).toBe('function');
  });

  it('does not pulse on a genuine token change while the budget is not exhausted', async () => {
    const rendered = render(
      React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div'))
    );
    h.capturedUrls = [];

    h.accessTokenState.accessToken = 'tok-2';
    await act(async () => {
      rendered.rerender(
        React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div'))
      );
    });

    expect(h.capturedUrls).not.toContain(null);
  });

  // The pulse hands the socket a fresh reconnect budget immediately, not only once it opens -
  // otherwise a second trigger (another token change, or a refocus) landing anywhere in that
  // still-connecting window would pulse AGAIN mid-backoff: the exact stale-timer/thundering-herd
  // case the pulse's own guard comment warns against, and onOpen never fires to clear the guard
  // if the reconnect fails again.
  it('does not pulse a second time from a token change landing mid-backoff, before the pulsed attempt opens', async () => {
    const rendered = render(
      React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div'))
    );
    const opts = h.capturedOptions.current;
    await act(async () => {
      opts.onReconnectStop(20);
    });

    h.accessTokenState.accessToken = 'tok-2';
    await act(async () => {
      rendered.rerender(
        React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div'))
      );
    });
    h.capturedUrls = [];

    // No onOpen in between - the pulsed attempt is still connecting when a second change lands.
    h.accessTokenState.accessToken = 'tok-3';
    await act(async () => {
      rendered.rerender(
        React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div'))
      );
    });

    expect(h.capturedUrls).not.toContain(null);
  });
});

describe('WebsocketProvider - self-armed recovery after budget exhaustion', () => {
  beforeEach(() => {
    // The watchdog is a real interval, so the fake clock has to be installed BEFORE mount -
    // an interval armed with the real timer is not the one these tests advance.
    vi.useFakeTimers();
    h.probeIdentity.mockReset();
    h.probeIdentity.mockResolvedValue(undefined);
    h.capturedOptions.current = null as unknown as Record<string, (arg: unknown) => void>;
    h.capturedUrls = [];
    h.readyState = 1;
    h.accessTokenState.accessToken = 'tok';
    h.accessTokenState.mfaPending = false;
    stubVisibility('visible');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const mount = () => {
    render(React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div')));
    return h.capturedOptions.current;
  };

  // The gap both triggers above leave open: a tab that stays focused AND holds a still-valid
  // token produces neither a focus/visibilitychange event nor a token change - the exhausting
  // attempt's own /api/identify probe gets the unchanged token back. Without a third,
  // self-armed trigger such a tab stayed dead until its token happened to rotate (up to the
  // 30-minute TTL).
  it('pulses the url itself once the budget is exhausted, with no focus event and no token change', async () => {
    const opts = mount();
    await act(async () => {
      opts.onReconnectStop(20); // the budget genuinely ran out - no pending backoff timer left
    });
    h.capturedUrls = [];

    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });

    expect(h.capturedUrls).toContain(null);
    expect(typeof h.capturedUrls[h.capturedUrls.length - 1]).toBe('function');
  });

  it('does not pulse during a healthy backoff (budget not yet exhausted)', async () => {
    mount(); // no onReconnectStop - a reconnect attempt may still be pending its own backoff
    h.capturedUrls = [];

    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });

    expect(h.capturedUrls).not.toContain(null);
  });

  it('does not pulse a healthy open socket (onOpen clears the exhausted flag)', async () => {
    const opts = mount();
    await act(async () => {
      opts.onReconnectStop(20);
      opts.onOpen({});
    });
    h.capturedUrls = [];

    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });

    expect(h.capturedUrls).not.toContain(null);
  });

  it('does not pulse in a hidden tab (the return to visible pulses instead)', async () => {
    const opts = mount();
    await act(async () => {
      opts.onReconnectStop(20);
    });
    h.capturedUrls = [];
    stubVisibility('hidden');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });

    expect(h.capturedUrls).not.toContain(null);
  });

  // One exhaustion buys exactly one pulse: the pulse clears the exhausted flag as it fires, so
  // the ticks that follow are no-ops until a whole fresh budget has been spent. Without that,
  // this would re-pulse every tick and cancel the library's own jittered backoff on each one.
  it('pulses once per exhausted budget, however many intervals elapse', async () => {
    const opts = mount();
    await act(async () => {
      opts.onReconnectStop(20);
    });
    h.capturedUrls = [];

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });

    expect(h.capturedUrls.filter(passedUrl => passedUrl === null)).toHaveLength(1);
  });
});

describe('WebsocketProvider - connect URL carries a single-use ticket, never the JWT', () => {
  beforeEach(() => {
    h.apiPost.mockReset();
    h.apiPost.mockResolvedValue({ data: { ticket: 'ticket-abc' } });
    h.capturedUrl.current = null;
    h.accessTokenState.accessToken = 'tok';
    h.accessTokenState.mfaPending = false;
  });

  const mountAndGetUrlGetter = () => {
    render(React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div')));
    return h.capturedUrl.current;
  };

  it('passes a url getter (not a static url) so a fresh ticket is minted per connect', () => {
    expect(typeof mountAndGetUrlGetter()).toBe('function');
  });

  it('mints a ticket and returns a URL carrying ?ticket= and no token=', async () => {
    const getUrl = mountAndGetUrlGetter() as () => Promise<string>;
    const resolved = await getUrl();
    expect(h.apiPost).toHaveBeenCalledWith('/api/websocket/ticket', undefined, { timeout: 20_000 });
    const url = new URL(resolved);
    expect(url.origin + url.pathname).toBe('wss://example/ws');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ticket: 'ticket-abc',
      handoffPlatform: 'web',
      handoffName: 'Web browser',
      handoffClientId: expect.stringMatching(/^[a-f0-9]{8}$/),
    });
    expect(resolved).not.toContain('token=');
  });
});

describe('WebsocketProvider - liveness probe for a half-open socket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.sendMessage.mockReset();
    h.capturedUrls = [];
    h.readyState = 1;
    h.accessTokenState.accessToken = 'tok';
    stubVisibility('visible');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const mount = () => {
    render(React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div')));
    return h.capturedOptions.current;
  };

  const refocus = async () => {
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
  };

  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  it('keeps the socket when anything answers the probe within the window', async () => {
    const opts = mount();
    h.capturedUrls = [];

    await refocus();
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    await act(async () => {
      opts.onMessage({ data: 'pong' });
    });
    await advance(LIVENESS_PROBE_TIMEOUT_MS + 100);

    expect(h.capturedUrls).not.toContain(null);
  });

  it('drops a socket that stays silent so it reconnects now', async () => {
    mount();
    h.capturedUrls = [];

    await refocus();
    await advance(LIVENESS_PROBE_TIMEOUT_MS + 100);

    expect(h.capturedUrls).toContain(null);
    expect(typeof h.capturedUrls[h.capturedUrls.length - 1]).toBe('function');
  });

  it('sends one probe when focus, visibilitychange and online fire together', async () => {
    mount();

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });

    expect(h.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not probe a socket that is not open', async () => {
    h.readyState = 0;
    mount();

    await refocus();

    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('probes when a timer gap shows the machine slept, with no focus event', async () => {
    mount();
    // Jump the wall clock without running the intervening ticks, as a suspended machine does.
    vi.setSystemTime(Date.now() + SLEEP_CHECK_INTERVAL_MS + SLEEP_GAP_THRESHOLD_MS + 1_000);
    await advance(SLEEP_CHECK_INTERVAL_MS);

    expect(h.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('WebsocketProvider - catch-up refetch after a reconnect', () => {
  beforeEach(() => {
    h.queryClient.invalidateQueries.mockReset();
    h.accessTokenState.accessToken = 'tok';
  });

  const element = () => React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement('div'));

  it('does not refetch on the first connect', () => {
    h.readyState = 0;
    const { rerender } = render(element());
    h.readyState = 1;
    rerender(element());

    expect(h.queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('refetches the quest lists and invites once when the socket comes back', () => {
    h.readyState = 1;
    const { rerender } = render(element());
    h.readyState = 3;
    rerender(element());
    h.readyState = 0;
    rerender(element());
    h.readyState = 1;
    rerender(element());
    rerender(element());

    expect(h.queryClient.invalidateQueries).toHaveBeenCalledTimes(3);
    expect(h.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['quests', 'session'] });
    expect(h.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['invites'] });
  });

  it('re-reads single notebooks on reconnect, not the notebook lists', () => {
    h.readyState = 1;
    const { rerender } = render(element());
    h.readyState = 3;
    rerender(element());
    h.readyState = 1;
    rerender(element());

    const call = h.queryClient.invalidateQueries.mock.calls
      .map(([filters]) => filters as { queryKey: string[]; predicate?: (q: { queryKey: unknown[] }) => boolean })
      .find(filters => filters.queryKey[0] === 'sessions');
    expect(call?.predicate?.({ queryKey: ['sessions', 'a'.repeat(24)] })).toBe(true);
    expect(call?.predicate?.({ queryKey: ['sessions', 'favorites'] })).toBe(false);
  });
});

describe('WebsocketProvider - hasEverOpened tells a first connect from a reconnect', () => {
  let hasEverOpened: boolean | undefined;
  const Reader = () => {
    hasEverOpened = useWebsocket().hasEverOpened;
    return null;
  };
  const element = () =>
    React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement(Reader));

  beforeEach(() => {
    hasEverOpened = undefined;
    h.accessTokenState.accessToken = 'tok';
  });

  it('is false while the first connection is still opening', () => {
    h.readyState = 0;
    render(element());

    expect(hasEverOpened).toBe(false);
  });

  it('latches true on the first open and stays true after the socket drops', () => {
    h.readyState = 0;
    const { rerender } = render(element());
    h.readyState = 1;
    rerender(element());
    expect(hasEverOpened).toBe(true);

    h.readyState = 3;
    rerender(element());
    h.readyState = 0;
    rerender(element());
    expect(hasEverOpened).toBe(true);
  });
});

describe('WebsocketProvider - reassembles fanout-chunked frames before dispatch', () => {
  const received: unknown[] = [];
  let lastJsonMessage: unknown = null;
  let resetLastJsonMessage = () => {};

  const Subscriber = () => {
    const ws = useWebsocket();
    lastJsonMessage = ws.lastJsonMessage;
    resetLastJsonMessage = ws.resetLastJsonMessage;
    React.useEffect(
      () =>
        ws.subscribeToAction('data_update' as Parameters<typeof ws.subscribeToAction>[0], async message => {
          received.push(message);
        }),
      [ws.subscribeToAction]
    );
    return null;
  };

  beforeEach(() => {
    received.length = 0;
    lastJsonMessage = null;
    h.queryClient.invalidateQueries.mockReset();
    h.readyState = 1;
    h.accessTokenState.accessToken = 'tok';
    stubVisibility('visible');
  });

  const mount = () => {
    render(React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement(Subscriber)));
    // The last-message store is module-global, so start each test from empty.
    act(() => resetLastJsonMessage());
    return h.capturedOptions.current;
  };

  // A >120 KB push, split the way the fanout splits it.
  const message = { action: 'data_update', subscriptionId: 's1', data: { body: 'x'.repeat(130 * 1024) } };
  const raw = JSON.stringify(message);
  const parts = (id: string, count: number) => {
    const size = Math.ceil(raw.length / count);
    return Array.from({ length: count }, (_, i) =>
      JSON.stringify({
        _chunked: true,
        _chunkId: id,
        _chunkIndex: i,
        _totalChunks: count,
        _data: raw.slice(i * size, (i + 1) * size),
      })
    );
  };

  const send = async (opts: Record<string, (arg: unknown) => void>, data: string) => {
    await act(async () => {
      opts.onMessage({ data });
    });
  };

  it('dispatches a chunked message to its action listener exactly once, as if it were unchunked', async () => {
    const opts = mount();
    const [a, b, c] = parts('m1', 3);
    await send(opts, c);
    await send(opts, a);
    await send(opts, a);
    expect(received).toHaveLength(0);
    await send(opts, b);
    await send(opts, b);

    expect(received).toEqual([message]);
    expect(lastJsonMessage).toBeNull();
    expect(h.queryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('still dispatches an unchunked message on the existing path', async () => {
    const opts = mount();
    await send(opts, raw);
    await send(opts, JSON.stringify({ action: 'unlistened', n: 1 }));

    expect(received).toEqual([message]);
    expect(lastJsonMessage).toEqual({ action: 'unlistened', n: 1 });
  });

  it('discards a partial message when the socket reconnects', async () => {
    const opts = mount();
    const [a, b] = parts('m1', 2);
    await send(opts, a);
    await act(async () => {
      opts.onClose({ code: 1006 });
      opts.onOpen({});
    });
    await send(opts, b);

    expect(received).toHaveLength(0);
    expect(lastJsonMessage).toBeNull();
  });

  it('warns and refetches when a chunked message is refused', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const opts = mount();
      const [a] = parts('m1', 2);
      await send(opts, JSON.stringify({ ...JSON.parse(a), _totalChunks: 1e9 }));

      expect(warn).toHaveBeenCalledWith('[WebSocket] Lost a chunked message:', 'too many chunks');
      expect(h.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['quests', 'session'] });
    } finally {
      warn.mockRestore();
    }
  });

  it('refetches once a partial message times out, with no further frames arriving', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const opts = mount();
      const [a] = parts('m1', 2);
      await send(opts, a);
      expect(h.queryClient.invalidateQueries).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(WS_CHUNK_TTL_MS * 2);
      });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(h.queryClient.invalidateQueries).toHaveBeenCalledTimes(1);
      expect(received).toHaveLength(0);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('WebsocketProvider - reauth after a token refresh', () => {
  let send: ReturnType<typeof useWebsocket>['sendJsonMessage'] = () => {};

  const Sender = () => {
    send = useWebsocket().sendJsonMessage;
    return null;
  };
  const element = () =>
    React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement(Sender));

  beforeEach(() => {
    vi.useFakeTimers();
    h.sendJsonMessage.mockReset();
    h.queryClient.invalidateQueries.mockReset();
    h.readyState = 1;
    h.accessTokenState.accessToken = 'tok';
    h.accessTokenState.mfaPending = false;
    stubVisibility('visible');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // The server's answer to a reauth, then the whole window its re-sends are spread over.
  const resubscribeRequired = () => {
    act(() => {
      h.capturedOptions.current.onMessage({ data: JSON.stringify({ action: 'resubscribe_required' }) });
    });
  };
  const resubscribeRequiredAndSettle = () => {
    resubscribeRequired();
    act(() => {
      vi.advanceTimersByTime(RESUBSCRIBE_JITTER_MS);
    });
  };

  const refreshTo = async (rendered: ReturnType<typeof render>, token: string | null) => {
    h.accessTokenState.accessToken = token;
    await act(async () => {
      rendered.rerender(element());
    });
  };

  it('sends reauth_connection with the new token on an open socket', async () => {
    const rendered = render(element());
    expect(h.sendJsonMessage).not.toHaveBeenCalled();

    await refreshTo(rendered, 'tok-2');

    expect(h.sendJsonMessage).toHaveBeenCalledWith({ action: 'reauth_connection', accessToken: 'tok-2' });
  });

  it('does not send reauth while the socket is not open, or when the token is cleared', async () => {
    h.readyState = 0;
    const rendered = render(element());
    await refreshTo(rendered, 'tok-2');
    h.readyState = 1;
    await act(async () => {
      rendered.rerender(element());
    });
    await refreshTo(rendered, null);

    expect(h.sendJsonMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'reauth_connection' }));
  });

  it('re-sends tracked subscriptions with the current token on resubscribe_required', async () => {
    const rendered = render(element());
    const subscribe = (subscriptionId: string) =>
      ({
        action: 'subscribe_query',
        subscriptionId,
        collectionName: 'organizations',
        query: { _id: 'org-a' },
        fetchInitialData: true,
        initialDataAfterSubscribe: true,
      }) as unknown as Parameters<typeof send>[0];
    act(() => {
      send(subscribe('s1'));
      send(subscribe('s2'));
      send({ action: 'unsubscribe_query', subscriptionId: 's2' } as unknown as Parameters<typeof send>[0]);
    });
    await refreshTo(rendered, 'tok-2');
    h.sendJsonMessage.mockClear();

    resubscribeRequiredAndSettle();

    expect(h.sendJsonMessage).toHaveBeenCalledTimes(1);
    expect(h.sendJsonMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'subscribe_query',
        subscriptionId: 's1',
        accessToken: 'tok-2',
        collectionName: 'organizations',
        query: { _id: 'org-a' },
        fetchInitialData: true,
        initialDataAfterSubscribe: true,
      })
    );
    expect(h.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['quests', 'session'] });
    expect(h.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['invites'] });
  });

  describe('subscriptions are sent once per reconnect and once per resubscribe_required', () => {
    const subscribe = (subscriptionId: string) =>
      ({ action: 'subscribe_query', subscriptionId, collectionName: 'quests', query: {} }) as unknown as Parameters<
        typeof send
      >[0];
    const subscribeSends = (subscriptionId: string) =>
      h.sendJsonMessage.mock.calls.filter(
        ([message]) => message.action === 'subscribe_query' && message.subscriptionId === subscriptionId
      );

    it('replays each tracked subscription exactly once on resubscribe_required', async () => {
      render(element());
      act(() => {
        send(subscribe('s1'));
        send(subscribe('s2'));
      });
      h.sendJsonMessage.mockClear();

      resubscribeRequiredAndSettle();

      expect(subscribeSends('s1')).toHaveLength(1);
      expect(subscribeSends('s2')).toHaveLength(1);
    });

    it('replays each subscription exactly once on a resubscribe_required after a reconnect and the hooks re-send', async () => {
      render(element());
      act(() => {
        send(subscribe('s1'));
        send(subscribe('s2'));
      });
      act(() => {
        h.capturedOptions.current.onClose({ code: 1006, reason: '' });
        h.capturedOptions.current.onOpen({});
      });
      act(() => {
        send(subscribe('s1'));
        send(subscribe('s2'));
      });
      h.sendJsonMessage.mockClear();

      resubscribeRequiredAndSettle();

      expect(subscribeSends('s1')).toHaveLength(1);
      expect(subscribeSends('s2')).toHaveLength(1);
    });

    it('leaves the re-send after a reconnect to the hooks, so a resubscribe_required then replays nothing stale', async () => {
      render(element());
      act(() => {
        send(subscribe('s1'));
        send(subscribe('s2'));
      });
      act(() => {
        h.capturedOptions.current.onClose({ code: 1006, reason: '' });
      });
      h.sendJsonMessage.mockClear();

      resubscribeRequiredAndSettle();
      expect(subscribeSends('s1')).toHaveLength(0);
      expect(subscribeSends('s2')).toHaveLength(0);

      // The hooks resubscribe after the reconnect; that is the one send per subscription.
      act(() => {
        send(subscribe('s1'));
        send(subscribe('s2'));
      });
      expect(subscribeSends('s1')).toHaveLength(1);
      expect(subscribeSends('s2')).toHaveLength(1);
    });
  });

  it('keeps the same sendJsonMessage identity across a token refresh, so hooks do not resubscribe', async () => {
    const seen: (typeof send)[] = [];
    const Capture = () => {
      seen.push(useWebsocket().sendJsonMessage);
      return null;
    };
    const captureElement = () =>
      React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement(Capture));
    const rendered = render(captureElement());

    h.accessTokenState.accessToken = 'tok-2';
    await act(async () => {
      rendered.rerender(captureElement());
    });

    expect(new Set(seen).size).toBe(1);
    h.sendJsonMessage.mockClear();
    act(() => {
      seen[0]({ action: 'unsubscribe_query', subscriptionId: 's1' } as unknown as Parameters<typeof send>[0]);
    });
    expect(h.sendJsonMessage).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'tok-2' }));
  });

  describe('a token refreshed while the socket is connecting', () => {
    // The ticket POST as the token-attach interceptor sent it.
    const ticketResponse = (sentToken: string) => ({
      data: { ticket: 'ticket-abc' },
      config: { headers: { Authorization: `Bearer ${sentToken}` } },
    });

    beforeEach(() => {
      h.apiPost.mockReset();
      h.apiPost.mockResolvedValue(ticketResponse('tok'));
    });

    const open = async (rendered: ReturnType<typeof render>) => {
      h.readyState = 1;
      await act(async () => {
        h.capturedOptions.current.onOpen({});
        rendered.rerender(element());
      });
    };

    it('sends reauth_connection on open when the token changed after the ticket was minted', async () => {
      h.readyState = 0;
      const rendered = render(element());
      await act(async () => {
        await (h.capturedUrl.current as () => Promise<string>)();
      });

      await refreshTo(rendered, 'tok-2');
      expect(h.sendJsonMessage).not.toHaveBeenCalled();

      await open(rendered);

      expect(h.sendJsonMessage).toHaveBeenCalledTimes(1);
      expect(h.sendJsonMessage).toHaveBeenCalledWith({ action: 'reauth_connection', accessToken: 'tok-2' });
    });

    it('does not send reauth on open when the token was refreshed while the ticket was being minted', async () => {
      // An expiry reconnect: the ticket POST's 401 handling refreshes the token mid-request.
      h.readyState = 0;
      h.apiPost.mockImplementation(async () => {
        h.accessTokenState.accessToken = 'tok-2';
        return ticketResponse('tok-2');
      });
      const rendered = render(element());
      await act(async () => {
        await (h.capturedUrl.current as () => Promise<string>)();
      });
      await act(async () => {
        rendered.rerender(element());
      });

      await open(rendered);

      expect(h.sendJsonMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'reauth_connection' }));
    });

    it('sends reauth_connection on open when the store moved on while the POST carried the older token', async () => {
      h.readyState = 0;
      h.apiPost.mockImplementation(async () => {
        h.accessTokenState.accessToken = 'tok-2';
        return ticketResponse('tok');
      });
      const rendered = render(element());
      await act(async () => {
        await (h.capturedUrl.current as () => Promise<string>)();
      });
      await act(async () => {
        rendered.rerender(element());
      });

      await open(rendered);

      expect(h.sendJsonMessage).toHaveBeenCalledTimes(1);
      expect(h.sendJsonMessage).toHaveBeenCalledWith({ action: 'reauth_connection', accessToken: 'tok-2' });
    });

    it('does not send reauth on open when the token is unchanged since the ticket was minted', async () => {
      h.readyState = 0;
      const rendered = render(element());
      await act(async () => {
        await (h.capturedUrl.current as () => Promise<string>)();
      });

      await open(rendered);

      expect(h.sendJsonMessage).not.toHaveBeenCalled();
    });
  });
  describe('re-sends after resubscribe_required are spread over time', () => {
    const MANY = 60;
    const subscribe = (subscriptionId: string) =>
      ({ action: 'subscribe_query', subscriptionId, collectionName: 'quests', query: {} }) as unknown as Parameters<
        typeof send
      >[0];
    const subscribeSends = () =>
      h.sendJsonMessage.mock.calls.filter(([message]) => message.action === 'subscribe_query');
    const mountWithMany = () => {
      render(element());
      act(() => {
        for (let i = 0; i < MANY; i++) send(subscribe(`s${i}`));
      });
      h.sendJsonMessage.mockClear();
      // Subscription i waits i/MANY of the window.
      let draw = 0;
      vi.spyOn(Math, 'random').mockImplementation(() => (draw++ % MANY) / MANY);
    };

    it('sends none of many subscriptions in the same tick as the answer', () => {
      mountWithMany();
      resubscribeRequired();

      expect(subscribeSends()).toHaveLength(0);
    });

    it('sends each of many subscriptions exactly once, across the window rather than at once', () => {
      mountWithMany();
      resubscribeRequired();

      act(() => {
        vi.advanceTimersByTime(RESUBSCRIBE_JITTER_MS / 2);
      });
      const halfway = subscribeSends().length;
      expect(halfway).toBeGreaterThan(MANY / 4);
      expect(halfway).toBeLessThan((MANY * 3) / 4);

      act(() => {
        vi.advanceTimersByTime(RESUBSCRIBE_JITTER_MS / 2);
      });
      const ids = subscribeSends().map(([message]) => message.subscriptionId);
      expect(ids).toHaveLength(MANY);
      expect(new Set(ids).size).toBe(MANY);
    });

    it('refetches once, after the last re-send', () => {
      mountWithMany();
      resubscribeRequired();

      act(() => {
        vi.advanceTimersByTime(RESUBSCRIBE_JITTER_MS / 2);
      });
      expect(h.queryClient.invalidateQueries).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(RESUBSCRIBE_JITTER_MS / 2);
      });
      expect(subscribeSends()).toHaveLength(MANY);
      expect(h.queryClient.invalidateQueries.mock.calls.filter(([arg]) => arg.queryKey[0] === 'invites')).toHaveLength(
        1
      );
    });

    it('does not re-send a subscription that was dropped while its re-send waited', () => {
      mountWithMany();
      resubscribeRequired();
      act(() => {
        send({ action: 'unsubscribe_query', subscriptionId: `s${MANY - 1}` } as unknown as Parameters<typeof send>[0]);
        vi.advanceTimersByTime(RESUBSCRIBE_JITTER_MS);
      });

      const ids = subscribeSends().map(([message]) => message.subscriptionId);
      expect(ids).toHaveLength(MANY - 1);
      expect(ids).not.toContain(`s${MANY - 1}`);
    });

    it('still sends each subscription once when a second answer arrives mid-window', () => {
      mountWithMany();
      resubscribeRequired();
      act(() => {
        vi.advanceTimersByTime(RESUBSCRIBE_JITTER_MS / 2);
      });
      const beforeSecond = subscribeSends().length;
      h.sendJsonMessage.mockClear();

      resubscribeRequiredAndSettle();

      const ids = subscribeSends().map(([message]) => message.subscriptionId);
      expect(beforeSecond).toBeLessThan(MANY);
      expect(ids).toHaveLength(MANY);
      expect(new Set(ids).size).toBe(MANY);
    });

    it('sends nothing left over once the socket closes', () => {
      mountWithMany();
      resubscribeRequired();
      act(() => {
        h.capturedOptions.current.onClose({ code: 1006, reason: '' });
        vi.advanceTimersByTime(RESUBSCRIBE_JITTER_MS);
      });

      expect(subscribeSends()).toHaveLength(0);
    });
  });

  describe('a token from the same session does not reauth a connection that does not need it', () => {
    const NOW = Date.UTC(2026, 0, 1);
    const TTL_MS = 30 * 60_000;
    const token = (expMs: number, sid = 'session-1') =>
      ['h', btoa(JSON.stringify({ sid, exp: Math.floor(expMs / 1000) })).replace(/=+$/, ''), 's'].join('.');
    const reauthSends = () =>
      h.sendJsonMessage.mock.calls.filter(([message]) => message.action === 'reauth_connection');

    beforeEach(() => {
      vi.setSystemTime(NOW);
      h.accessTokenState.accessToken = token(NOW + TTL_MS);
      h.accessTokenState.mfaPending = false;
      h.refreshSession.mockReset();
      h.refreshSession.mockResolvedValue({ accessToken: 'renewed' });
    });

    afterEach(() => {
      h.accessTokenState.mfaPending = false;
      h.accessTokenState.expired = false;
    });

    it('sends no reauth for tokens that arrive while the connection is far from expiry', async () => {
      const rendered = render(element());

      for (let i = 1; i <= 8; i++) await refreshTo(rendered, token(NOW + TTL_MS + i * 1000));

      expect(reauthSends()).toHaveLength(0);
    });

    it('sends one reauth with the newest token shortly before the connection expires', async () => {
      const rendered = render(element());
      for (let i = 1; i <= 8; i++) await refreshTo(rendered, token(NOW + 2 * TTL_MS + i * 1000));
      const newest = h.accessTokenState.accessToken;

      act(() => {
        vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MAX_MS - 1);
      });
      expect(reauthSends()).toHaveLength(0);

      // Stop at the first send: left unanswered, it would be retried later in the window.
      for (let waited = 0; waited < REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS && !reauthSends().length; waited += 1000) {
        act(() => {
          vi.advanceTimersByTime(1000);
        });
      }
      expect(reauthSends()).toEqual([[{ action: 'reauth_connection', accessToken: newest }]]);
    });

    it('measures from the token the connect ticket was minted with', async () => {
      const ticketToken = h.accessTokenState.accessToken as string;
      h.apiPost.mockReset();
      h.apiPost.mockResolvedValue({
        data: { ticket: 'ticket-abc' },
        config: { headers: { Authorization: `Bearer ${ticketToken}` } },
      });
      h.readyState = 0;
      const rendered = render(element());
      await act(async () => {
        await (h.capturedUrl.current as () => Promise<string>)();
      });
      const newer = token(NOW + 2 * TTL_MS);
      await refreshTo(rendered, newer);

      h.readyState = 1;
      await act(async () => {
        h.capturedOptions.current.onOpen({});
        rendered.rerender(element());
      });
      expect(reauthSends()).toHaveLength(0);

      act(() => {
        vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MAX_MS - 1);
      });
      expect(reauthSends()).toHaveLength(0);
      for (let waited = 0; waited < REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS && !reauthSends().length; waited += 1000) {
        act(() => {
          vi.advanceTimersByTime(1000);
        });
      }
      expect(reauthSends()).toEqual([[{ action: 'reauth_connection', accessToken: newer }]]);
    });

    it('renews the tab token once, shortly before the connection expires, when none is worth sending', async () => {
      const rendered = render(element());
      for (let i = 1; i <= 8; i++) await refreshTo(rendered, token(NOW + TTL_MS + i * 1000));

      act(() => {
        vi.advanceTimersByTime(TTL_MS - REAUTH_LEAD_MAX_MS - 1);
      });
      expect(h.refreshSession).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(REAUTH_LEAD_MAX_MS - REAUTH_LEAD_MIN_MS + 1);
      });
      expect(h.refreshSession).toHaveBeenCalledTimes(1);
      expect(reauthSends()).toHaveLength(0);
    });

    it('leaves a renewal that fails to the session, and sends nothing', async () => {
      h.refreshSession.mockRejectedValue(new Error('timeout'));
      render(element());

      await act(async () => {
        vi.advanceTimersByTime(2 * TTL_MS);
      });

      expect(h.refreshSession).toHaveBeenCalledTimes(1);
      expect(reauthSends()).toHaveLength(0);
    });

    it('does not renew the token of a tab that is waiting on MFA', async () => {
      h.accessTokenState.mfaPending = true;
      render(element());

      await act(async () => {
        vi.advanceTimersByTime(2 * TTL_MS);
      });

      expect(h.refreshSession).not.toHaveBeenCalled();
    });

    it('does not renew the token of a tab whose session has expired', async () => {
      h.accessTokenState.expired = true;
      render(element());

      await act(async () => {
        vi.advanceTimersByTime(2 * TTL_MS);
      });

      expect(h.refreshSession).not.toHaveBeenCalled();
    });

    it('stops with the socket: nothing is retried once it has closed', async () => {
      const rendered = render(element());
      const other = token(NOW + TTL_MS, 'session-2');
      await refreshTo(rendered, other);
      expect(reauthSends()).toHaveLength(1);

      act(() => {
        h.capturedOptions.current.onClose({ code: 1006, reason: '' });
        vi.advanceTimersByTime(60 * 60_000);
      });

      expect(reauthSends()).toHaveLength(1);
    });

    it('still sends at once for a token from another session', async () => {
      const rendered = render(element());
      const other = token(NOW + TTL_MS, 'session-2');

      await refreshTo(rendered, other);

      expect(reauthSends()).toEqual([[{ action: 'reauth_connection', accessToken: other }]]);
    });
  });
});

describe('WebsocketProvider - chat frames sent without their content', () => {
  it('gives listeners the saved message instead', async () => {
    const received: unknown[] = [];
    const Subscriber = () => {
      const { subscribeToAction } = useWebsocket();
      React.useEffect(
        () => subscribeToAction('streamed_chat_completion', async message => void received.push(message)),
        [subscribeToAction]
      );
      return null;
    };
    h.readyState = 1;
    h.accessTokenState.accessToken = 'tok';
    h.apiGet.mockResolvedValue({ data: { id: 'q1', sessionId: 's1', status: 'done', replies: ['whole reply'] } });
    render(React.createElement(WebsocketProvider, { url: 'wss://example/ws' }, React.createElement(Subscriber)));

    const frame = {
      action: 'streamed_chat_completion',
      contentOmitted: true,
      quest: { id: 'q1', sessionId: 's1', status: 'done' },
    };
    await act(async () => h.capturedOptions.current.onMessage({ data: JSON.stringify(frame) }));

    expect(h.apiGet).toHaveBeenCalledWith('/api/sessions/s1/chat/q1');
    expect(received).toEqual([
      { action: 'streamed_chat_completion', quest: { ...frame.quest, replies: ['whole reply'] } },
    ]);
  });
});
