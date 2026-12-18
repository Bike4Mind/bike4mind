import { describe, expect, it } from 'vitest';
import { CdpSession, type CdpTarget, type SocketLike } from './cdp';

const PORT = 45_124;
const target: CdpTarget = {
  id: 'w1',
  type: 'page',
  title: 'App',
  url: 'http://localhost:5173/',
  webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/page/w1`,
};

/** A socket that fires `first` (or nothing) once connected to, and records whether it was closed. */
function socketThat(first: 'open' | 'close' | 'error' | null) {
  const state = { closed: false };
  const factory = (): SocketLike => {
    const listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
    if (first) setTimeout(() => listeners.get(first)?.forEach(listener => listener({ data: null })), 0);
    return {
      addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      send: () => undefined,
      close: () => {
        state.closed = true;
      },
    } as SocketLike;
  };
  return { factory, state };
}

describe('CdpSession.open', () => {
  it('connects when the socket opens', async () => {
    await expect(CdpSession.open(target, PORT, socketThat('open').factory)).resolves.toBeInstanceOf(CdpSession);
  });

  it('fails instead of hanging when the socket closes before it opens', async () => {
    const { factory, state } = socketThat('close');
    await expect(CdpSession.open(target, PORT, factory)).rejects.toThrow(/closed the connection/);
    expect(state.closed).toBe(true);
  });

  it('fails instead of hanging when the handshake never finishes', async () => {
    const { factory, state } = socketThat(null);
    await expect(CdpSession.open(target, PORT, factory, 20)).rejects.toThrow(/no answer/);
    expect(state.closed).toBe(true);
  });

  it('refuses a socket on any port but the one app_launch chose', async () => {
    await expect(CdpSession.open(target, PORT + 1, socketThat('open').factory)).rejects.toThrow(/cannot be driven/);
  });
});
