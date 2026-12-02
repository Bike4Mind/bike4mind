import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKOFF_BASE_MS,
  BACKOFF_CEILING_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_FAILED_ATTEMPTS,
  RECYCLE_BEFORE_EXPIRY_MS,
  STABLE_OPEN_MS,
  WebLiveSocket,
  backoffDelay,
  type LiveSocket,
  type WebLiveSocketDeps,
} from './WebLiveSocket';

class FakeSocket implements LiveSocket {
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: LiveSocket['onopen'] = null;
  onmessage: LiveSocket['onmessage'] = null;
  onclose: LiveSocket['onclose'] = null;
  onerror: LiveSocket['onerror'] = null;
  constructor(
    readonly url: string,
    private readonly answersHeartbeats = false
  ) {}
  send(data: string): void {
    this.sent.push(data);
    if (this.answersHeartbeats) this.onmessage?.({ data: 'pong' });
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function setup(overrides: Partial<WebLiveSocketDeps> = {}, answersHeartbeats = false) {
  const sockets: FakeSocket[] = [];
  let ticket = 0;
  const deps = {
    connectUrl: vi.fn(async () => `wss://live.test/?ticket=${++ticket}`),
    createSocket: vi.fn((url: string) => {
      const socket = new FakeSocket(url, answersHeartbeats);
      sockets.push(socket);
      return socket;
    }),
    authExpiresAt: vi.fn(async (): Promise<number | null> => null),
    onMessage: vi.fn(),
    onOpen: vi.fn(),
    logger: { warn: vi.fn() },
    random: () => 0,
    ...overrides,
  } satisfies WebLiveSocketDeps;
  const live = new WebLiveSocket(deps);
  return { live, deps, sockets, last: () => sockets[sockets.length - 1] };
}

/** Lets the awaited ticket and expiry lookups resolve. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('WebLiveSocket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens with a fresh ticket and reports the first open', async () => {
    const { live, deps, last } = setup();
    live.start();
    await settle();
    last().open();
    expect(last().url).toBe('wss://live.test/?ticket=1');
    expect(deps.onOpen).toHaveBeenCalledWith('first');
    expect(live.getState()).toBe('open');
  });

  it('reconnects with a new ticket after a drop and reports it as a reconnect, for one catch-up', async () => {
    const { live, deps, sockets, last } = setup();
    live.start();
    await settle();
    last().open();
    await vi.advanceTimersByTimeAsync(STABLE_OPEN_MS);
    last().drop();
    expect(live.getState()).toBe('waiting');
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    expect(sockets).toHaveLength(2);
    expect(last().url).toBe('wss://live.test/?ticket=2');
    last().open();
    expect(vi.mocked(deps.onOpen).mock.calls).toEqual([['first'], ['reconnect']]);
  });

  it('backs off exponentially to the ceiling and gives up after the attempt budget', async () => {
    const { live, deps } = setup({ connectUrl: vi.fn(async () => Promise.reject(new Error('offline'))) });
    live.start();
    await settle();
    for (let attempt = 1; attempt <= MAX_FAILED_ATTEMPTS; attempt++) {
      expect(live.getState()).toBe('waiting');
      await vi.advanceTimersByTimeAsync(backoffDelay(attempt, () => 0));
    }
    expect(live.getState()).toBe('gave-up');
    expect(deps.connectUrl).toHaveBeenCalledTimes(MAX_FAILED_ATTEMPTS + 1);
    await vi.advanceTimersByTimeAsync(10 * BACKOFF_CEILING_MS);
    expect(deps.connectUrl).toHaveBeenCalledTimes(MAX_FAILED_ATTEMPTS + 1);
  });

  it('caps a single wait at the ceiling', () => {
    expect(backoffDelay(1, () => 0)).toBe(BACKOFF_BASE_MS);
    expect(backoffDelay(30, () => 0)).toBe(BACKOFF_CEILING_MS);
    expect(backoffDelay(30, () => 1)).toBe(BACKOFF_CEILING_MS * 1.25);
  });

  it('does not reset the budget for a socket that opens and drops at once', async () => {
    const { live, sockets, last } = setup();
    live.start();
    await settle();
    for (let attempt = 1; attempt <= MAX_FAILED_ATTEMPTS + 1; attempt++) {
      last().open();
      last().drop();
      await vi.advanceTimersByTimeAsync(backoffDelay(attempt, () => 0));
    }
    expect(live.getState()).toBe('gave-up');
    expect(sockets).toHaveLength(MAX_FAILED_ATTEMPTS + 1);
  });

  it('tries again with a fresh budget on wake after giving up', async () => {
    let fail = true;
    const { live, last } = setup({
      connectUrl: vi.fn(async () => (fail ? Promise.reject(new Error('offline')) : 'wss://live.test/?ticket=ok')),
    });
    live.start();
    await settle();
    for (let attempt = 1; attempt <= MAX_FAILED_ATTEMPTS; attempt++) {
      await vi.advanceTimersByTimeAsync(backoffDelay(attempt, () => 0));
    }
    expect(live.getState()).toBe('gave-up');
    fail = false;
    live.wake();
    await settle();
    last().open();
    expect(live.getState()).toBe('open');
  });

  it('stop closes the socket and ignores its late events', async () => {
    const { live, deps, last } = setup();
    live.start();
    await settle();
    const socket = last();
    live.stop();
    expect(socket.closed).toBe(true);
    socket.onopen?.({});
    expect(deps.onOpen).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(BACKOFF_CEILING_MS);
    expect(deps.createSocket).toHaveBeenCalledTimes(1);
    expect(live.getState()).toBe('stopped');
  });

  it('stop during the ticket request opens nothing', async () => {
    const { live, deps } = setup();
    live.start();
    live.stop();
    await settle();
    expect(deps.createSocket).not.toHaveBeenCalled();
  });

  it('heartbeats and reopens when a heartbeat goes unanswered', async () => {
    const { live, sockets, last } = setup();
    live.start();
    await settle();
    last().open();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(sockets[0].sent).toEqual([JSON.stringify({ action: 'heartbeat' })]);
    sockets[0].onmessage?.({ data: 'pong' });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMEOUT_MS);
    expect(sockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS - HEARTBEAT_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMEOUT_MS);
    expect(sockets[0].closed).toBe(true);
    expect(sockets).toHaveLength(2);
  });

  it('reopens just before the minting token expires', async () => {
    const expiresAt = Date.now() + 30 * 60_000;
    const { live, sockets, last } = setup({ authExpiresAt: vi.fn(async () => expiresAt) }, true);
    live.start();
    await settle();
    last().open();
    await vi.advanceTimersByTimeAsync(30 * 60_000 - RECYCLE_BEFORE_EXPIRY_MS - 1);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(sockets[0].closed).toBe(true);
    expect(sockets).toHaveLength(2);
  });

  it('passes text frames on', async () => {
    const { live, deps, last } = setup();
    live.start();
    await settle();
    last().open();
    last().onmessage?.({ data: '{"action":"x"}' });
    expect(deps.onMessage).toHaveBeenCalledWith('{"action":"x"}');
  });
});
