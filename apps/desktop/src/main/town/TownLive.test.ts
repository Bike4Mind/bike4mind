import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TownLiveEvent } from '@shared/town';
import type { LiveSocket } from '../claudeImport/WebLiveSocket';
import { LIVE_LINGER_MS, readTownFrame, TownLive } from './TownLive';

class FakeSocket implements LiveSocket {
  readyState = 1;
  closed = false;
  onopen: LiveSocket['onopen'] = null;
  onmessage: LiveSocket['onmessage'] = null;
  onclose: LiveSocket['onclose'] = null;
  onerror: LiveSocket['onerror'] = null;
  send = vi.fn();
  close(): void {
    this.closed = true;
  }
}

let sockets: FakeSocket[];
let sent: TownLiveEvent[];
let live: TownLive;
let accessExpiresAt: number | null;
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  sent = [];
  accessExpiresAt = null;
  live = new TownLive({
    connectUrl: async () => 'wss://live.example.test/?ticket=t',
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    authExpiresAt: async () => accessExpiresAt,
    logger: { warn: () => undefined },
    send: event => sent.push(event),
  });
});
afterEach(() => vi.useRealTimers());

async function open() {
  live.setVisible(true);
  await settle();
  sockets.at(-1)!.onopen?.({});
}

describe('readTownFrame', () => {
  it('takes only frames whose action is the town page kind', () => {
    const frame = { action: 'tavern_example', items: [1] };
    expect(readTownFrame(JSON.stringify(frame))).toEqual({ kind: 'ws', action: 'tavern_example', message: frame });
    for (const raw of ['pong', '[]', 'null', '{}', '{"action":1}', '{"action":"other"}', '{"action":"x_tavern_"}']) {
      expect(readTownFrame(raw), raw).toBeNull();
    }
  });
});

describe('TownLive', () => {
  it('connects only once the place is on screen, and says when it is connected or not', async () => {
    await settle();
    expect(sockets).toHaveLength(0);
    await open();
    expect(sent).toEqual([
      { kind: 'ws-state', connected: false },
      { kind: 'ws-state', connected: true },
    ]);
    sockets[0].onclose?.({});
    expect(sent.at(-1)).toEqual({ kind: 'ws-state', connected: false });
  });

  it('drops frames while hidden, closes after the linger, and reopens on return', async () => {
    await open();
    live.setVisible(false);
    sent.length = 0;
    sockets[0].onmessage?.({ data: '{"action":"tavern_example"}' });
    expect(sent).toEqual([]);
    live.setVisible(true);
    expect(sockets).toHaveLength(1);
    expect(sent).toEqual([{ kind: 'ws-state', connected: true }]);
    live.setVisible(false);
    await vi.advanceTimersByTimeAsync(LIVE_LINGER_MS);
    expect(sockets[0].closed).toBe(true);
    await open();
    expect(sockets).toHaveLength(2);
  });

  it('reports disconnection while replacing an expiring connection', async () => {
    accessExpiresAt = Date.now() + 90_000;
    await open();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets[0].closed).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(sent.at(-1)).toEqual({ kind: 'ws-state', connected: false });
    sockets[1].onopen?.({});
    expect(sent.at(-1)).toEqual({ kind: 'ws-state', connected: true });
  });

  it('closes at once on an account change and pushes nothing after it', async () => {
    await open();
    const { onmessage } = sockets[0];
    sent.length = 0;
    live.reset();
    expect(sockets[0].closed).toBe(true);
    onmessage?.({ data: '{"action":"tavern_example"}' });
    expect(sent).toEqual([]);
  });
});
