import { describe, expect, it, vi } from 'vitest';
import type { ChatStreamEvent, EventCursor } from '@shared/chat';
import type { HostConnectionState, HostEntry } from '@shared/hostConnection';
import { HOST_ERROR_CODES, HostRequestError, type HostNotificationParams } from '@shared/hostProtocol';
import { createSessionEventHub } from './sessionEvents';
import type { HostRegistry } from './hostRegistry';

type SessionEvent = HostNotificationParams<'session/event'>;
type Notification = { name: string; listener: (params: unknown, hostId: string) => void };
type Call = { hostId: string; method: string; params: unknown };
type Answer = { resolve(value: unknown): void; reject(error: unknown): void };

/** A host client whose requests wait until the test answers them, and whose events the test sends. */
function fakeClient() {
  const calls: Call[] = [];
  const answers: Answer[] = [];
  const listeners = new Set<(params: SessionEvent, hostId: string) => void>();
  const others = new Set<Notification>();
  const client = {
    request: vi.fn((hostId: string, method: string, params?: unknown) => {
      calls.push({ hostId, method, params });
      return new Promise((resolve, reject) => answers.push({ resolve, reject }));
    }),
    onNotification: vi.fn((name: string, listener: (params: SessionEvent, hostId: string) => void) => {
      if (name !== 'session/event') {
        const entry: Notification = { name, listener: listener as Notification['listener'] };
        others.add(entry);
        return () => others.delete(entry);
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  };
  return {
    // The fake is structurally the subset the hub calls; the generics of the real client add nothing here.
    client: client as unknown as Parameters<typeof createSessionEventHub>[0],
    calls,
    listeners,
    answer: async (index: number, value: unknown) => {
      answers[index]?.resolve(value);
      await flush();
    },
    fail: async (index: number, error: unknown) => {
      answers[index]?.reject(error);
      await flush();
    },
    notify: (name: string, params: unknown, hostId = 'local') => {
      for (const entry of [...others]) if (entry.name === name) entry.listener(params, hostId);
    },
    send: (seq: number, options: { sessionId?: string; hostId?: string; epoch?: string } = {}) => {
      const sessionId = options.sessionId ?? 's1';
      const event: ChatStreamEvent = { type: 'start', sessionId, messageId: `m${seq}` };
      for (const listener of [...listeners]) {
        listener({ sessionId, seq, epoch: options.epoch ?? 'e1', event }, options.hostId ?? 'local');
      }
    },
  };
}

const CONNECTED: HostConnectionState = {
  status: 'connected',
  info: {} as Extract<HostConnectionState, { status: 'connected' }>['info'],
  latencyMs: 1,
};
const OFFLINE: HostConnectionState = { status: 'offline', reason: 'unreachable', lastSeenAt: null };

/** The host registry as main pushes it: each host's state, changed by the test. */
function fakeRegistry(initial: Record<string, HostConnectionState>) {
  let entries: readonly HostEntry[] = [];
  const listeners = new Set<() => void>();
  const publish = (states: Record<string, HostConnectionState>) => {
    entries = Object.entries(states).map(
      ([hostId, state]) => ({ hostId, label: hostId, kind: 'remote', installConsent: false, state }) as HostEntry
    );
    for (const listener of [...listeners]) listener();
  };
  publish(initial);
  const registry: HostRegistry = {
    entries: () => entries,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { registry, publish, watchers: () => listeners.size };
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const cursor = (seq: number, epoch = 'e1'): { cursor: EventCursor } => ({ cursor: { epoch, seq } });
const ref = { hostId: 'local', sessionId: 's1' };
const seqsOf = (handler: ReturnType<typeof vi.fn>) =>
  handler.mock.calls.map(([event]) => Number(String((event as { messageId: string }).messageId).slice(1)));

describe('createSessionEventHub', () => {
  it('applies each event once and in order, holding those that arrive before the subscribe answer', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const event = vi.fn();
    hub.subscribe(ref, { event });

    host.send(5);
    host.send(6);
    expect(event).not.toHaveBeenCalled();
    await host.answer(0, cursor(5));
    host.send(6);
    host.send(7);

    expect(seqsOf(event)).toEqual([6, 7]);
    expect(host.calls[0]).toEqual({ hostId: 'local', method: 'session/subscribe', params: { sessionId: 's1' } });
  });

  it('delivers every event to two subscribers of one session over one subscription', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const first = vi.fn();
    const second = vi.fn();
    hub.subscribe(ref, { event: first });
    hub.subscribe(ref, { event: second });
    await host.answer(0, cursor(0));
    host.send(1);
    host.send(2);

    expect(seqsOf(first)).toEqual([1, 2]);
    expect(seqsOf(second)).toEqual([1, 2]);
    expect(host.calls.filter(call => call.method === 'session/subscribe')).toHaveLength(1);
  });

  it('keeps delivering to the other subscribers when one listener throws', async () => {
    const host = fakeClient();
    const reportError = vi.fn();
    const hub = createSessionEventHub(host.client, reportError);
    const healthy = vi.fn();
    hub.subscribe(ref, {
      event: () => {
        throw new Error('boom');
      },
    });
    hub.subscribe(ref, { event: healthy });
    await host.answer(0, cursor(0));
    host.send(1);

    expect(seqsOf(healthy)).toEqual([1]);
    expect(reportError).toHaveBeenCalledOnce();
  });

  it('resubscribes from its cursor on a seq gap and applies the replay in order', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const event = vi.fn();
    hub.subscribe(ref, { event });
    await host.answer(0, cursor(0));
    host.send(1);
    host.send(3);

    expect(host.calls[1]).toEqual({
      hostId: 'local',
      method: 'session/subscribe',
      params: { sessionId: 's1', after: { epoch: 'e1', seq: 1 } },
    });
    // The replay can land on either side of the answer; both are applied once.
    host.send(2);
    await host.answer(1, cursor(3));
    host.send(3);
    host.send(4);

    expect(seqsOf(event)).toEqual([1, 2, 3, 4]);
  });

  it('resyncs when the host no longer holds the missed events', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const event = vi.fn();
    const resync = vi.fn();
    const announced = vi.fn();
    hub.onResync(announced);
    hub.subscribe(ref, { event, resync });
    await host.answer(0, cursor(0));
    host.send(1);
    host.send(9);
    await host.fail(1, new HostRequestError({ code: HOST_ERROR_CODES.snapshotRequired, message: 'gone' }));

    expect(resync).toHaveBeenCalledOnce();
    expect(announced).toHaveBeenCalledWith('local');
    expect(host.calls[2]).toEqual({ hostId: 'local', method: 'session/subscribe', params: { sessionId: 's1' } });
    await host.answer(2, cursor(12));
    host.send(13);
    expect(seqsOf(event)).toEqual([1, 13]);
  });

  it('resyncs on an epoch change, which is a host that restarted', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const event = vi.fn();
    const resync = vi.fn();
    hub.subscribe(ref, { event, resync });
    await host.answer(0, cursor(4));
    host.send(1, { epoch: 'e2' });

    expect(event).not.toHaveBeenCalled();
    expect(resync).toHaveBeenCalledOnce();
    await host.answer(1, cursor(1, 'e2'));
    host.send(2, { epoch: 'e2' });
    expect(seqsOf(event)).toEqual([2]);
  });

  it('keys subscriptions by host, so the same session id on another host is separate', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const local = vi.fn();
    const remote = vi.fn();
    hub.subscribe(ref, { event: local });
    hub.subscribe({ hostId: 'box', sessionId: 's1' }, { event: remote });
    await host.answer(0, cursor(0));
    await host.answer(1, cursor(0));
    host.send(1, { hostId: 'box' });

    expect(local).not.toHaveBeenCalled();
    expect(seqsOf(remote)).toEqual([1]);
  });

  it('unsubscribes only when the last holder releases, and stops listening when none remain', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const releaseFirst = hub.subscribe(ref, { event: vi.fn() });
    const releaseSecond = hub.subscribe(ref, { event: vi.fn() });
    await host.answer(0, cursor(0));

    releaseFirst();
    expect(host.calls.some(call => call.method === 'session/unsubscribe')).toBe(false);
    releaseSecond();
    expect(host.calls.at(-1)).toEqual({ hostId: 'local', method: 'session/unsubscribe', params: { sessionId: 's1' } });
    expect(host.listeners.size).toBe(0);
  });

  it('resyncs a session whose resume main gave up on', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const resync = vi.fn();
    hub.subscribe(ref, { event: vi.fn(), resync });
    await host.answer(0, cursor(3));

    host.notify('session/resyncRequired', { sessionId: 's1' });
    host.notify('session/resyncRequired', { sessionId: 'other' });

    expect(resync).toHaveBeenCalledTimes(1);
    expect(host.calls[1]).toEqual({ hostId: 'local', method: 'session/subscribe', params: { sessionId: 's1' } });
    expect(host.calls).toHaveLength(2);
  });

  it('retries a first subscribe that failed when the session is next subscribed', async () => {
    const host = fakeClient();
    const reportError = vi.fn();
    const hub = createSessionEventHub(host.client, reportError);
    const first = vi.fn();
    hub.subscribe(ref, { event: first });
    await host.fail(0, new Error('host busy'));
    expect(reportError).toHaveBeenCalledTimes(1);

    const second = vi.fn();
    hub.subscribe(ref, { event: second });
    expect(host.calls.filter(call => call.method === 'session/subscribe')).toHaveLength(2);
    await host.answer(1, cursor(4));
    host.send(5);
    expect(seqsOf(first)).toEqual([5]);
    expect(seqsOf(second)).toEqual([5]);
  });

  it('applies events held before the subscribe answer in seq order', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const handler = vi.fn();
    hub.subscribe(ref, { event: handler });
    host.send(3);
    host.send(2);
    await host.answer(0, cursor(1));
    expect(seqsOf(handler)).toEqual([2, 3]);
  });

  it('announces one resync per host when several of its sessions resync together', async () => {
    const host = fakeClient();
    const hub = createSessionEventHub(host.client, vi.fn());
    const announced = vi.fn();
    hub.onResync(announced);
    hub.subscribe(ref, { event: vi.fn() });
    hub.subscribe({ hostId: 'local', sessionId: 's2' }, { event: vi.fn() });
    await host.answer(0, cursor(0));
    await host.answer(1, cursor(0));

    host.send(1, { epoch: 'e2' });
    host.send(1, { epoch: 'e2', sessionId: 's2' });
    await flush();

    expect(announced).toHaveBeenCalledTimes(1);
    expect(announced).toHaveBeenCalledWith('local');
  });

  describe('following the host registry', () => {
    const offline = () => new HostRequestError({ code: HOST_ERROR_CODES.capabilityUnavailable, message: 'offline' });
    const subscribes = (host: ReturnType<typeof fakeClient>) =>
      host.calls.filter(call => call.method === 'session/subscribe');

    it('opens a subscription that failed while its host was away once the host is back, then reads it, once', async () => {
      const host = fakeClient();
      const hosts = fakeRegistry({ local: OFFLINE });
      const hub = createSessionEventHub(host.client, vi.fn(), hosts.registry);
      const order: string[] = [];
      const resync = vi.fn(() => order.push(`read after ${subscribes(host).length} subscribes`));
      hub.subscribe(ref, { event: vi.fn(), resync });
      await host.fail(0, offline());

      hosts.publish({ local: CONNECTED });
      hosts.publish({ local: { ...CONNECTED, latencyMs: 9 } });
      await flush();

      expect(subscribes(host)).toHaveLength(2);
      expect(host.calls[1].params).toEqual({ sessionId: 's1' });
      expect(order).toEqual(['read after 2 subscribes']);
    });

    it('reads an open session again when its host comes back, leaving its subscription to main', async () => {
      const host = fakeClient();
      const hosts = fakeRegistry({ local: CONNECTED });
      const hub = createSessionEventHub(host.client, vi.fn(), hosts.registry);
      const resync = vi.fn();
      const event = vi.fn();
      hub.subscribe(ref, { event, resync });
      await host.answer(0, cursor(2));

      hosts.publish({ local: OFFLINE });
      hosts.publish({ local: CONNECTED });
      await flush();

      // Main's WindowConnection resubscribes it from the last event the window saw; a second
      // subscribe from here would only replay the same events again.
      expect(host.calls).toHaveLength(1);
      expect(resync).toHaveBeenCalledTimes(1);
      // Still at its cursor, so main's replay applies.
      host.send(3);
      expect(event).toHaveBeenCalledTimes(1);
    });

    it('announces nothing host-wide on a reconnect, and touches no other host', async () => {
      const host = fakeClient();
      const hosts = fakeRegistry({ local: CONNECTED, devbox: CONNECTED });
      const hub = createSessionEventHub(host.client, vi.fn(), hosts.registry);
      const announced = vi.fn();
      hub.onResync(announced);
      const resync = vi.fn();
      hub.subscribe(ref, { event: vi.fn(), resync });
      await host.answer(0, cursor(2));

      hosts.publish({ local: CONNECTED, devbox: OFFLINE });
      hosts.publish({ local: CONNECTED, devbox: CONNECTED });
      await flush();

      expect(host.calls).toHaveLength(1);
      expect(resync).not.toHaveBeenCalled();
      expect(announced).not.toHaveBeenCalled();
    });

    it('takes a host first seen connected as it is, reading only a session that failed to open', async () => {
      const host = fakeClient();
      const hosts = fakeRegistry({});
      const hub = createSessionEventHub(host.client, vi.fn(), hosts.registry);
      const opened = vi.fn();
      const failed = vi.fn();
      hub.subscribe(ref, { event: vi.fn(), resync: opened });
      await host.answer(0, cursor(2));
      hub.subscribe({ hostId: 'devbox', sessionId: 's2' }, { event: vi.fn(), resync: failed });
      await host.fail(1, offline());

      hosts.publish({ local: CONNECTED, devbox: CONNECTED });
      await flush();

      expect(opened).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledTimes(1);
      expect(host.calls.slice(2)).toEqual([
        { hostId: 'devbox', method: 'session/subscribe', params: { sessionId: 's2' } },
      ]);
    });

    it('forgets a removed host, so one added again under its id is new', async () => {
      const host = fakeClient();
      const hosts = fakeRegistry({ devbox: OFFLINE });
      const hub = createSessionEventHub(host.client, vi.fn(), hosts.registry);
      const resync = vi.fn();
      hub.subscribe({ hostId: 'devbox', sessionId: 's2' }, { event: vi.fn(), resync });
      await host.answer(0, cursor(2));

      hosts.publish({});
      hosts.publish({ devbox: CONNECTED });
      await flush();

      expect(resync).not.toHaveBeenCalled();
    });

    it('watches the registry only while it holds a subscription', () => {
      const host = fakeClient();
      const hosts = fakeRegistry({ local: CONNECTED });
      const hub = createSessionEventHub(host.client, vi.fn(), hosts.registry);
      const stopListening = hub.onResync(vi.fn());
      expect(hosts.watchers()).toBe(0);

      const release = hub.subscribe(ref, { event: vi.fn() });
      expect(hosts.watchers()).toBe(1);
      release();
      expect(hosts.watchers()).toBe(0);
      stopListening();
    });
  });
});
