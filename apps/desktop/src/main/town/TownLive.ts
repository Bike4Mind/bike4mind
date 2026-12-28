import { z } from 'zod';
import { TOWN_LIVE_ACTION_PREFIX, type TownLiveEvent } from '@shared/town';
import { WebLiveSocket, type WebLiveSocketDeps } from '../claudeImport/WebLiveSocket';

/** How long the socket outlives the page's last moment on screen, so a glance away does not reopen it. */
export const LIVE_LINGER_MS = 15_000;

const liveFrameSchema = z.looseObject({ action: z.string().startsWith(TOWN_LIVE_ACTION_PREFIX) });

/** The realtime event for the page in a raw socket frame, or null for every frame that is not the town's. */
export function readTownFrame(raw: string): TownLiveEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The heartbeat answer is the bare string `pong`.
    return null;
  }
  const frame = liveFrameSchema.safeParse(parsed);
  return frame.success ? { kind: 'ws', action: frame.data.action, message: parsed } : null;
}

type TownLiveDeps = Pick<WebLiveSocketDeps, 'connectUrl' | 'createSocket' | 'authExpiresAt' | 'logger'> & {
  send(event: TownLiveEvent): void;
};

/**
 * The town's own realtime connection, open only while the place is on screen. It is a second
 * connection beside the synced chats' (claudeImport/WebLiveUpdates.ts) rather than a shared one:
 * each is closed on an account change by its own owner, so neither can keep the other's old
 * account's socket alive.
 */
export class TownLive {
  private readonly socket: WebLiveSocket;
  private visible = false;
  private connected = false;
  private lingerTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: TownLiveDeps) {
    this.socket = new WebLiveSocket({
      connectUrl: deps.connectUrl,
      createSocket: deps.createSocket,
      authExpiresAt: deps.authExpiresAt,
      logger: deps.logger,
      onMessage: raw => {
        const event = this.visible ? readTownFrame(raw) : null;
        if (event) deps.send(event);
      },
      onOpen: () => this.setConnected(true),
      onClosed: () => this.setConnected(false),
    });
  }

  setVisible(visible: boolean): void {
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    const shown = visible && !this.visible;
    this.visible = visible;
    if (!visible) {
      this.lingerTimer = setTimeout(() => this.socket.stop(), LIVE_LINGER_MS);
      this.lingerTimer.unref?.();
      return;
    }
    this.socket.start();
    this.socket.wake();
    // Frames that came in while it was hidden were dropped; a connected state makes the page refetch.
    if (shown) this.deps.send(this.connectionState());
  }

  connectionState(): TownLiveEvent {
    return { kind: 'ws-state', connected: this.connected };
  }

  /** Signed out or account switched: the socket belongs to the account that opened it. */
  reset(): void {
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    this.visible = false;
    this.socket.stop();
  }

  private setConnected(connected: boolean): void {
    this.connected = connected;
    if (this.visible) this.deps.send({ kind: 'ws-state', connected });
  }
}
