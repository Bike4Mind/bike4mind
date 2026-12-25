/**
 * One websocket to the Bike4Mind realtime endpoint, held only while something asks for it
 * (WebLiveUpdates opens it while a synced web chat is open). Every reconnect is bounded: the
 * backoff doubles to a ceiling and gives up after MAX_FAILED_ATTEMPTS in a row, until `wake()`
 * (a chat opened, the window focused) grants a fresh budget. Missed frames are not replayed by the
 * server, so each reopen after the first tells the owner to catch up once.
 */

/** The subset of the WHATWG WebSocket this class drives; Node and Electron main ship it as a global. */
export interface LiveSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

const OPEN = 1;

export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_CEILING_MS = 60_000;
/** Failed opens in a row before the socket stops trying until the next `wake()`. */
export const MAX_FAILED_ATTEMPTS = 8;
/** The gateway drops a socket idle for 10 minutes; the web client and CLI both ping well inside it. */
export const HEARTBEAT_INTERVAL_MS = 4 * 60_000;
/** A heartbeat with no answer by then means the socket is dead without having said so. */
export const HEARTBEAT_TIMEOUT_MS = 30_000;
/**
 * A ticket connection lasts only as long as the access token that minted it. Reopening this long
 * before that token expires mints the new ticket from the token AuthService has refreshed by then
 * (it refreshes 5 minutes ahead).
 */
export const RECYCLE_BEFORE_EXPIRY_MS = 60_000;
const MIN_RECYCLE_DELAY_MS = 30_000;
/**
 * A socket must stay open this long before its drop stops counting as a failure. Without it, a
 * server that accepts and at once closes would be retried at the base delay forever.
 */
export const STABLE_OPEN_MS = 30_000;

export interface WebLiveSocketDeps {
  /** A fresh, single-use connect URL (mints a ticket); throws when it cannot. */
  connectUrl(): Promise<string>;
  createSocket(url: string): LiveSocket;
  /** When the access token behind the next ticket expires (epoch ms), or null when unknown. */
  authExpiresAt(): Promise<number | null>;
  onMessage(data: string): void;
  /** `reconnect` on every open after the first of a `start()`: frames sent meanwhile were lost. */
  onOpen(kind: 'first' | 'reconnect'): void;
  /** An open socket is gone, whether it dropped, is being replaced or was stopped. */
  onClosed?(): void;
  logger: { warn(message: string): void };
  random?: () => number;
}

export type WebLiveSocketState = 'stopped' | 'connecting' | 'open' | 'waiting' | 'gave-up';

export class WebLiveSocket {
  private socket: LiveSocket | null = null;
  private state: WebLiveSocketState = 'stopped';
  private failures = 0;
  private openedOnce = false;
  /** Bumped by stop() and each new attempt, so a late callback of an older socket does nothing. */
  private generation = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatDeadline: NodeJS.Timeout | null = null;
  private recycleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: WebLiveSocketDeps) {}

  getState(): WebLiveSocketState {
    return this.state;
  }

  start(): void {
    if (this.state !== 'stopped') return;
    this.openedOnce = false;
    this.failures = 0;
    void this.connect();
  }

  /** A fresh retry budget when the socket gave up; a no-op while it is open or trying. */
  wake(): void {
    if (this.state !== 'gave-up') return;
    this.failures = 0;
    void this.connect();
  }

  stop(): void {
    this.generation++;
    const wasOpen = this.state === 'open';
    this.state = 'stopped';
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket) this.detachAndClose(socket);
    if (wasOpen) this.deps.onClosed?.();
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    this.state = 'connecting';
    this.clearTimers();
    let url: string;
    let expiresAt: number | null;
    try {
      [url, expiresAt] = await Promise.all([this.deps.connectUrl(), this.deps.authExpiresAt()]);
    } catch (error) {
      if (generation !== this.generation) return;
      this.deps.logger.warn(`WEB LIVE: could not get a connect ticket: ${describe(error)}`);
      this.retry();
      return;
    }
    if (generation !== this.generation) return;

    let socket: LiveSocket;
    try {
      socket = this.deps.createSocket(url);
    } catch (error) {
      this.deps.logger.warn(`WEB LIVE: could not open the socket: ${describe(error)}`);
      this.retry();
      return;
    }
    this.socket = socket;
    let openedAt: number | null = null;
    socket.onopen = () => {
      if (generation !== this.generation) return;
      openedAt = Date.now();
      this.state = 'open';
      this.startHeartbeat(generation);
      this.scheduleRecycle(generation, expiresAt);
      const kind = this.openedOnce ? 'reconnect' : 'first';
      this.openedOnce = true;
      this.deps.onOpen(kind);
    };
    socket.onmessage = event => {
      if (generation !== this.generation) return;
      if (this.heartbeatDeadline) clearTimeout(this.heartbeatDeadline);
      this.heartbeatDeadline = null;
      if (typeof event.data === 'string') this.deps.onMessage(event.data);
    };
    socket.onerror = () => {
      // onclose follows and does the retry; the event itself carries nothing worth logging.
    };
    socket.onclose = () => {
      if (generation !== this.generation) return;
      this.socket = null;
      if (openedAt !== null) this.deps.onClosed?.();
      if (openedAt !== null && Date.now() - openedAt >= STABLE_OPEN_MS) this.failures = 0;
      this.retry();
    };
  }

  private retry(): void {
    this.clearTimers();
    this.failures++;
    if (this.failures > MAX_FAILED_ATTEMPTS) {
      this.state = 'gave-up';
      this.deps.logger.warn(`WEB LIVE: gave up after ${MAX_FAILED_ATTEMPTS} failed attempts`);
      return;
    }
    this.state = 'waiting';
    const delay = backoffDelay(this.failures, this.deps.random ?? Math.random);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
    this.retryTimer.unref?.();
  }

  private startHeartbeat(generation: number): void {
    this.heartbeatTimer = setInterval(() => {
      const socket = this.socket;
      if (generation !== this.generation || !socket || socket.readyState !== OPEN) return;
      // Armed before the send: any frame clears it, and the answer may come back at once.
      if (!this.heartbeatDeadline) {
        this.heartbeatDeadline = setTimeout(() => {
          this.heartbeatDeadline = null;
          if (generation !== this.generation) return;
          this.deps.logger.warn('WEB LIVE: no answer to a heartbeat; reopening');
          this.reopen();
        }, HEARTBEAT_TIMEOUT_MS);
        this.heartbeatDeadline.unref?.();
      }
      socket.send(JSON.stringify({ action: 'heartbeat' }));
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  private scheduleRecycle(generation: number, expiresAt: number | null): void {
    if (expiresAt === null) return;
    const delay = Math.max(MIN_RECYCLE_DELAY_MS, expiresAt - RECYCLE_BEFORE_EXPIRY_MS - Date.now());
    this.recycleTimer = setTimeout(() => {
      this.recycleTimer = null;
      if (generation === this.generation) this.reopen();
    }, delay);
    this.recycleTimer.unref?.();
  }

  /** Drop the current socket and open a new one now; it counts as a reconnect for catch-up. */
  private reopen(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket) this.detachAndClose(socket);
    if (this.state === 'open') this.deps.onClosed?.();
    void this.connect();
  }

  private detachAndClose(socket: LiveSocket): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close(1000, 'closing');
    } catch {
      // Closing a socket that never finished opening can throw; it is being dropped either way.
    }
  }

  private clearTimers(): void {
    for (const timer of [this.retryTimer, this.heartbeatDeadline, this.recycleTimer]) {
      if (timer) clearTimeout(timer);
    }
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.retryTimer = null;
    this.heartbeatTimer = null;
    this.heartbeatDeadline = null;
    this.recycleTimer = null;
  }
}

/** Exponential from BACKOFF_BASE_MS, capped at BACKOFF_CEILING_MS, plus up to a quarter of jitter. */
export function backoffDelay(attempt: number, random: () => number): number {
  const base = Math.min(BACKOFF_CEILING_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(base + base * 0.25 * random());
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The runtime's own WebSocket (Node and Electron main ship it as a global) behind LiveSocket. */
export function openRuntimeSocket(url: string): LiveSocket {
  const socket = new WebSocket(url);
  const adapter: LiveSocket = {
    get readyState() {
      return socket.readyState;
    },
    send: data => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  socket.addEventListener('open', event => adapter.onopen?.(event));
  socket.addEventListener('message', event => adapter.onmessage?.({ data: event.data }));
  socket.addEventListener('close', event => adapter.onclose?.(event));
  socket.addEventListener('error', event => adapter.onerror?.(event));
  return adapter;
}
