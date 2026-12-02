import type { HostBridgeApi, HostNotificationDelivery } from '@shared/hostBridge';
import { createHostClient } from '@shared/hostClient';
import { hostServesMethod, type GatedHostMethod } from '@shared/hostProtocol';
import { LOCAL_HOST_ID, type ConnectionManager, type HostClientEndpoint } from '../host/ConnectionManager';
import { LocalSessionFeed } from './LocalSessionFeed';
import { LocalUsageReader } from './LocalUsageReader';

export type { LocalSessions } from './localSessions';
export type { LocalUsageReader } from './LocalUsageReader';

export type LocalHost = {
  sessions: LocalSessionFeed;
  usage: LocalUsageReader;
};

/**
 * Main's own client id on the connection manager. Window clients use their webContents id, which
 * Electron numbers from 1, so this one never collides with a window's.
 */
export const APP_CLIENT_ID = -1;

/**
 * Main's protocol client on the local host, for consumers that live in main rather than in a
 * window (the menu-bar watch, the needs-you monitor, Fleet). It is a client like a window's: its
 * own connection, its own subscriptions, resumed across reconnects. It offers no client/*
 * requests, since it has no window to serve them from.
 */
export function registerLocalHost(manager: ConnectionManager, log: (message: string) => void): LocalHost {
  const listeners = new Set<(delivery: HostNotificationDelivery) => void>();
  const endpoint: HostClientEndpoint = {
    id: APP_CLIENT_ID,
    deliver: delivery => {
      for (const listener of listeners) listener(delivery);
    },
    // Main's client lives as long as the app; the manager's dispose closes its connections.
    onClosed: () => undefined,
    isClosed: () => false,
    offersClientRequests: false,
  };
  const bridge: HostBridgeApi = {
    request: (hostId, method, params) => manager.request(endpoint, hostId, method, params),
    onNotification: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const state = () => manager.list().find(host => host.hostId === LOCAL_HOST_ID)?.state;
  const connected = () => state()?.status === 'connected';
  const serves = (method: GatedHostMethod) => {
    const current = state();
    return (
      current?.status === 'connected' &&
      hostServesMethod(method, { capabilities: current.info.capabilities, agreedMinor: current.info.protocol.minor })
    );
  };
  const client = createHostClient(
    () => bridge,
    (message, detail) => log(`${message}: ${JSON.stringify(detail)}`)
  );
  const feed = new LocalSessionFeed({
    client,
    hostId: LOCAL_HOST_ID,
    connection: {
      connected,
      servesTurnCursor: () => serves('session/turnCursor'),
      onChanged: listener => {
        let last = connected();
        return manager.onStateChanged(() => {
          const next = connected();
          if (next === last) return;
          last = next;
          listener(next);
        });
      },
    },
    log,
  });
  feed.start();
  const usage = new LocalUsageReader({
    client,
    hostId: LOCAL_HOST_ID,
    connected,
    serves: () => serves('usage/local'),
  });
  return { sessions: feed, usage };
}
