import { describe, expect, it, vi } from 'vitest';
import type { ChatSessionStatusEvent, ChatSessionSummary, ChatStreamEvent } from '@shared/chat';
import type { HostBridgeApi, HostNotificationDelivery } from '@shared/hostBridge';
import { createHostClient } from '@shared/hostClient';
import { hostRequest, type HostNotification } from '@shared/hostProtocol';
import { HostEventRelay } from '../../host/server/HostEventRelay';
import { HostServer, type HostServerRuntime } from '../../host/server/HostServer';
import { SessionEventLog } from '../chat/SessionEventLog';
import { LocalSessionFeed } from './LocalSessionFeed';
import type { MainStreamEvent } from './localSessions';

const HOST = 'local';

const summary = (id: string): ChatSessionSummary =>
  ({
    id,
    title: id,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
    messageCount: 1,
  }) as ChatSessionSummary;

/**
 * The feed against the real HostServer and SessionEventLog: what it replays, from where, and what
 * it holds a subscription for, is decided by the host's own code rather than a script of it.
 */
function setup(options: { sessions?: string[]; servesTurnCursor?: boolean } = {}) {
  // The host's clock and main's, moved apart so a test can tell which one stamped a `start`.
  const clocks = { host: 1_000, main: 500_000 };
  const eventLog = new SessionEventLog({ epoch: 'epoch-1', now: () => clocks.host });
  const statuses = new Map<string, ChatSessionStatusEvent>();
  const inProgress = new Set<string>();
  const sessions = (options.sessions ?? ['a', 'b']).map(summary);
  const runtime = {
    listSessions: async () => sessions,
    sessionStatuses: () => [...statuses.values()],
    service: {
      eventsSince: (sessionId: string, after: { epoch: string; seq: number }) => eventLog.since(sessionId, after),
    },
    eventLog,
    turnCursor: (sessionId: string) => eventLog.turnCursor(sessionId, inProgress.has(sessionId)),
  } as unknown as HostServerRuntime;
  const relay = new HostEventRelay(error => {
    throw error;
  });
  const server = new HostServer(runtime, relay, { warn: vi.fn() });
  const sink = relay.tee({
    streamEvent: () => undefined,
    sessionSummary: () => undefined,
    sessionStatus: () => undefined,
    queueChanged: () => undefined,
    taskDecisions: () => undefined,
    loopChanged: () => undefined,
  });

  const listeners = new Set<(delivery: HostNotificationDelivery) => void>();
  const connection = server.connect(message => {
    if ('id' in message) return;
    for (const listener of listeners) listener({ hostId: HOST, notification: message as HostNotification });
  });
  const calls: string[] = [];
  /** Runs once, after the host answered the next request for this method and before the feed sees it. */
  const afterAnswer = new Map<string, () => void>();
  let nextId = 0;
  const bridge: HostBridgeApi = {
    request: async (_hostId, method, params) => {
      calls.push(method);
      const response = await connection.handle(hostRequest(++nextId, method, params));
      const hook = afterAnswer.get(method);
      afterAnswer.delete(method);
      hook?.();
      return 'result' in response ? { ok: true, result: response.result } : { ok: false, error: response.error };
    },
    onNotification: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  let connected = false;
  const connectionListeners = new Set<(connected: boolean) => void>();
  const feed = new LocalSessionFeed({
    client: createHostClient(() => bridge),
    hostId: HOST,
    connection: {
      connected: () => connected,
      servesTurnCursor: () => options.servesTurnCursor ?? true,
      onChanged: listener => {
        connectionListeners.add(listener);
        return () => connectionListeners.delete(listener);
      },
    },
    log: vi.fn(),
    now: () => clocks.main,
  });
  const received: MainStreamEvent[] = [];
  const late: string[] = [];
  feed.onStream(event => received.push(event));
  feed.onTurnJoinedLate(sessionId => late.push(sessionId));
  feed.start();

  const settle = async () => {
    for (let round = 0; round < 10; round += 1) await new Promise(resolve => setTimeout(resolve, 0));
  };
  const emit = (event: ChatStreamEvent) => sink.streamEvent(eventLog.append(event));
  const status = (event: ChatSessionStatusEvent) => {
    if (event.status === 'done' && !event.background) statuses.delete(event.sessionId);
    else statuses.set(event.sessionId, event);
    sink.sessionStatus(event, true);
  };
  const host = {
    emit,
    status,
    /** A turn being set up: busy, with no reply opened yet. */
    prepareTurn(sessionId: string) {
      inProgress.add(sessionId);
      status({ sessionId, status: 'processing' });
    },
    /** As ChatService runs one: the session goes busy, then the reply's `start` is appended. */
    startTurn(sessionId: string, messageId: string) {
      inProgress.add(sessionId);
      status({ sessionId, status: 'processing' });
      emit({ type: 'start', sessionId, messageId });
    },
    endTurn(sessionId: string, messageId: string) {
      emit({ type: 'done', sessionId, messageId, content: 'ok' });
      inProgress.delete(sessionId);
      status({ sessionId, status: 'done' });
    },
    rotate: (sessionId: string) => eventLog.rotate(sessionId),
  };

  return {
    feed,
    host,
    clocks,
    calls,
    received,
    late,
    afterAnswer,
    settle,
    count: (method: string) => calls.filter(call => call === method).length,
    types: (sessionId: string) => received.filter(event => event.sessionId === sessionId).map(event => event.type),
    async setConnected(next: boolean) {
      connected = next;
      for (const listener of connectionListeners) listener(next);
      await settle();
    },
  };
}

describe('LocalSessionFeed on the host protocol', () => {
  it('follows no idle session: N idle sessions cost no cursor read and no subscription', async () => {
    const ids = Array.from({ length: 50 }, (_, index) => `idle-${index}`);
    const { feed, host, count, setConnected, settle } = setup({ sessions: ids });
    // Settled but with a background command still running: idle as far as a turn goes.
    host.status({ sessionId: 'idle-0', status: 'done', background: { running: 1, label: 'sleep 60' } });
    await setConnected(true);
    host.status({ sessionId: 'idle-1', status: 'done' });
    await settle();
    expect(count('session/turnCursor')).toBe(0);
    expect(count('session/subscribe')).toBe(0);
    expect(feed.followedSessions()).toEqual([]);
  });

  it("gives a session it never followed its turn's start, and lets go once the turn settles", async () => {
    const { feed, host, types, count, setConnected, settle } = setup();
    // An earlier turn, before main connected: its events are not this turn's.
    host.startTurn('a', 'r0');
    host.endTurn('a', 'r0');
    await setConnected(true);

    host.startTurn('a', 'r1');
    host.emit({
      type: 'tool-start',
      sessionId: 'a',
      messageId: 'r1',
      call: { id: 'c1', name: 'bash', input: {}, status: 'running' },
    } as ChatStreamEvent);
    await settle();
    expect(types('a')).toEqual(['start', 'tool-start']);
    expect(feed.followedSessions()).toEqual(['a']);

    host.endTurn('a', 'r1');
    await settle();
    expect(types('a')).toEqual(['start', 'tool-start', 'done']);
    expect(feed.followedSessions()).toEqual([]);
    expect(count('session/unsubscribe')).toBe(1);
    host.emit({
      type: 'usage',
      sessionId: 'a',
      messageId: 'r1',
      usage: { inputTokens: 1, outputTokens: 1 },
    } as ChatStreamEvent);
    await settle();
    expect(types('a')).toHaveLength(3);
  });

  it('replays the start of a turn already running when it connects', async () => {
    const { host, types, setConnected } = setup();
    host.startTurn('a', 'r1');
    host.emit({
      type: 'usage',
      sessionId: 'a',
      messageId: 'r1',
      usage: { inputTokens: 1, outputTokens: 1 },
    } as ChatStreamEvent);
    await setConnected(true);
    expect(types('a')).toEqual(['start', 'usage']);
  });

  it('stamps a replayed start with when the host opened the reply, and a live one with when it arrived', async () => {
    const { host, clocks, received, setConnected, settle } = setup();
    clocks.host = 10_000;
    host.startTurn('a', 'r1');
    clocks.main = 90_000;
    await setConnected(true);
    expect(received.find(event => event.type === 'start')).toMatchObject({ messageId: 'r1', startedAt: 10_000 });

    host.endTurn('a', 'r1');
    await settle();
    clocks.host = 95_000;
    clocks.main = 95_004;
    host.startTurn('a', 'r2');
    await settle();
    expect(received.filter(event => event.type === 'start').at(-1)).toMatchObject({
      messageId: 'r2',
      startedAt: 95_004,
    });
  });

  it('stamps the start of a turn that was still being set up at connect when it arrives', async () => {
    const { host, clocks, received, setConnected, settle } = setup();
    // Busy, but no reply opened yet: the cursor read answers `preparing`, with no start time.
    host.prepareTurn('a');
    await setConnected(true);
    clocks.host = 120_000;
    clocks.main = 120_003;
    host.emit({ type: 'start', sessionId: 'a', messageId: 'r1' });
    await settle();
    expect(received.find(event => event.type === 'start')).toMatchObject({ messageId: 'r1', startedAt: 120_003 });
  });

  it("still gets the next turn's start when the session's seq moved while it was not followed", async () => {
    const { host, types, late, setConnected, settle } = setup();
    await setConnected(true);
    host.startTurn('a', 'r1');
    host.endTurn('a', 'r1');
    await settle();
    // Background output while idle moves the seq on and is never followed.
    for (let index = 0; index < 3; index += 1) {
      host.emit({
        type: 'background-output',
        sessionId: 'a',
        processId: 'p1',
        stream: 'stdout',
        text: 'tick',
      } as ChatStreamEvent);
    }
    host.startTurn('a', 'r2');
    await settle();
    expect(types('a')).toEqual(['start', 'done', 'start']);
    expect(late).toEqual([]);
  });

  it('asks again where the turn starts when an edit rotated the log between the cursor and the subscribe', async () => {
    const { host, received, late, count, afterAnswer, setConnected, settle } = setup();
    await setConnected(true);
    afterAnswer.set('session/turnCursor', () => {
      // The user edited a message: the reply is replaced under a new epoch before the subscribe lands.
      host.emit({
        type: 'done',
        sessionId: 'a',
        messageId: 'r1',
        content: '',
        stopReason: 'aborted',
      } as ChatStreamEvent);
      host.rotate('a');
      host.emit({ type: 'start', sessionId: 'a', messageId: 'r2' });
    });
    host.startTurn('a', 'r1');
    await settle();
    expect(count('session/turnCursor')).toBe(2);
    expect(received.filter(event => event.type === 'start').map(event => event.messageId)).toEqual(['r2']);
    expect(late).toEqual([]);
  });

  it('subscribes to nothing when the turn ended between its status and the cursor read', async () => {
    const { feed, host, count, afterAnswer, setConnected, settle } = setup();
    await setConnected(true);
    afterAnswer.set('session/statuses', () => undefined);
    host.status({ sessionId: 'a', status: 'processing' });
    // The status arrived; the turn was already over by the time the cursor was read.
    host.emit({ type: 'start', sessionId: 'a', messageId: 'r1' });
    host.emit({ type: 'done', sessionId: 'a', messageId: 'r1', content: 'ok' });
    await settle();
    expect(count('session/turnCursor')).toBe(1);
    expect(count('session/subscribe')).toBe(0);
    expect(feed.followedSessions()).toEqual([]);
  });

  it('keeps a status change the host sent while it was reading the sessions at connect', async () => {
    const { feed, host, afterAnswer, count, setConnected } = setup();
    host.startTurn('a', 'r1');
    // The turn ends while the session list is on its way back.
    afterAnswer.set('session/list', () => host.endTurn('a', 'r1'));
    await setConnected(true);
    expect(feed.sessionStatuses()).toEqual([]);
    expect(feed.followedSessions()).toEqual([]);
    expect(count('session/subscribe')).toBe(0);
  });

  it('drops text and reasoning deltas, so main does no per-token work', async () => {
    const { host, types, setConnected, settle } = setup();
    await setConnected(true);
    host.startTurn('a', 'r1');
    host.emit({ type: 'delta', sessionId: 'a', messageId: 'r1', text: 'hel' } as ChatStreamEvent);
    host.emit({ type: 'reasoning', sessionId: 'a', messageId: 'r1', text: 'hmm' } as ChatStreamEvent);
    host.emit({ type: 'phase', sessionId: 'a', messageId: 'r1', phase: { kind: 'responding' } } as ChatStreamEvent);
    await settle();
    expect(types('a')).toEqual(['start', 'phase']);
  });

  it('on a host without session/turnCursor, follows from now and says the turn was joined late', async () => {
    const { host, types, late, count, setConnected, settle } = setup({ servesTurnCursor: false });
    // The turn was already under way when main connected; without the cursor its start is out of reach.
    host.startTurn('a', 'r1');
    await setConnected(true);
    host.emit({
      type: 'usage',
      sessionId: 'a',
      messageId: 'r1',
      usage: { inputTokens: 1, outputTokens: 1 },
    } as ChatStreamEvent);
    await settle();
    expect(count('session/turnCursor')).toBe(0);
    expect(types('a')).toEqual(['usage']);
    expect(late).toEqual(['a']);
  });

  it('after a reconnect, lets go of a turn that settled while away and follows one that started', async () => {
    const { feed, host, types, count, setConnected, settle } = setup();
    await setConnected(true);
    host.startTurn('a', 'r1');
    await settle();
    expect(feed.followedSessions()).toEqual(['a']);

    await setConnected(false);
    host.endTurn('a', 'r1');
    host.startTurn('b', 'r2');
    await setConnected(true);
    expect(feed.followedSessions()).toEqual(['b']);
    expect(count('session/unsubscribe')).toBe(1);
    expect(types('b')).toEqual(['start']);
  });
});
