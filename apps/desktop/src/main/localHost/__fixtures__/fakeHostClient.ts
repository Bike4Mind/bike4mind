import { vi } from 'vitest';
import type { HostClient } from '@shared/hostClient';
import type { HostMethod, HostNotificationName, HostNotificationParams } from '@shared/hostProtocol';

type Handler = (params: unknown) => unknown;

/**
 * A HostClient over a scripted host: `handle` answers a method, `notify` sends a notification, and
 * `requests` records every call in order.
 */
export function fakeHostClient(hostId: string) {
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Set<(params: unknown, hostId: string) => void>>();
  const requests: Array<{ method: string; params: unknown }> = [];

  const client: HostClient = {
    request: vi.fn(async (_hostId: string, method: HostMethod, params?: unknown) => {
      requests.push({ method, params });
      const handler = handlers.get(method);
      if (!handler) throw new Error(`unscripted ${method}`);
      return handler(params);
    }) as unknown as HostClient['request'],
    onNotification: (name, listener) => {
      const set = listeners.get(name) ?? new Set();
      listeners.set(name, set);
      const wrapped = listener as (params: unknown, hostId: string) => void;
      set.add(wrapped);
      return () => set.delete(wrapped);
    },
  };

  return {
    client,
    requests,
    handle(method: HostMethod, handler: Handler): void {
      handlers.set(method, handler);
    },
    notify<N extends HostNotificationName>(name: N, params: HostNotificationParams<N>, from = hostId): void {
      for (const listener of listeners.get(name) ?? []) listener(params, from);
    },
    calls(method: HostMethod): unknown[] {
      return requests.filter(request => request.method === method).map(request => request.params);
    },
  };
}
