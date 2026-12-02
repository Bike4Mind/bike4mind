import { describe, expect, it, vi } from 'vitest';
import type { ChatSessionStatusEvent, ChatSessionSummary, ChatStreamEvent } from '@shared/chat';
import { HOST_ERROR_CODES, HostRequestError } from '@shared/hostProtocol';
import { fakeHostClient } from './__fixtures__/fakeHostClient';
import { LocalSessionFeed } from './LocalSessionFeed';

const HOST = 'local';
const EPOCH = 'epoch-1';
const REPLY_STARTED_AT = Date.parse('2026-10-16T11:59:00.000Z');

function summary(id: string, extra: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return {
    id,
    title: id,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
    messageCount: 0,
    mode: 'code',
    ...extra,
  } as ChatSessionSummary;
}

function setup(options: { sessions?: ChatSessionSummary[]; statuses?: ChatSessionStatusEvent[] } = {}) {
  const host = fakeHostClient(HOST);
  let sessions = options.sessions ?? [summary('a'), summary('b'), summary('old', { archived: true })];
  let statuses = options.statuses ?? [{ sessionId: 'a', status: 'processing' }];
  host.handle('session/list', () => ({ sessions }));
  host.handle('session/statuses', () => ({ statuses }));
  host.handle('session/turnCursor', () => ({
    turn: { phase: 'replying', turnStart: { epoch: EPOCH, seq: 2 }, startedAt: REPLY_STARTED_AT },
  }));
  host.handle('session/subscribe', () => ({ cursor: { epoch: EPOCH, seq: 3 } }));
  host.handle('session/unsubscribe', () => ({}));
  host.handle('request/respond', () => ({}));
  let connected = false;
  const connectionListeners = new Set<(connected: boolean) => void>();
  const timers: Array<() => void> = [];
  const log = vi.fn();
  const feed = new LocalSessionFeed({
    client: host.client,
    hostId: HOST,
    connection: {
      connected: () => connected,
      servesTurnCursor: () => true,
      onChanged: listener => {
        connectionListeners.add(listener);
        return () => connectionListeners.delete(listener);
      },
    },
    log,
    setTimer: callback => timers.push(callback),
    clearTimer: () => undefined,
  });
  const availability: boolean[] = [];
  const late: string[] = [];
  feed.onAvailability(available => availability.push(available));
  feed.onTurnJoinedLate(sessionId => late.push(sessionId));
  feed.start();
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  return {
    host,
    feed,
    log,
    availability,
    late,
    timers,
    settle,
    async setConnected(next: boolean) {
      connected = next;
      for (const listener of connectionListeners) listener(next);
      await settle();
    },
    setSessions(next: ChatSessionSummary[]) {
      sessions = next;
    },
    setStatuses(next: ChatSessionStatusEvent[]) {
      statuses = next;
    },
  };
}

const delta = (sessionId: string): ChatStreamEvent =>
  ({ type: 'delta', sessionId, messageId: 'm1', text: 'hi' }) as unknown as ChatStreamEvent;

describe('LocalSessionFeed', () => {
  it('is unavailable, with no statuses, until the connection is up and read', async () => {
    const { feed, setConnected, availability } = setup();
    expect(feed.available()).toBe(false);
    expect(feed.sessionStatuses()).toEqual([]);
    await setConnected(true);
    expect(feed.available()).toBe(true);
    expect(feed.sessionStatuses()).toEqual([{ sessionId: 'a', status: 'processing' }]);
    expect(availability).toEqual([true]);
  });

  it('follows only the sessions with a turn under way, from where that turn started', async () => {
    const { host, setConnected } = setup({
      statuses: [
        { sessionId: 'a', status: 'processing' },
        { sessionId: 'b', status: 'done', background: { running: 1, label: 'sleep 60' } },
        { sessionId: 'c', status: 'needs-action', unreadReply: true },
      ],
    });
    await setConnected(true);
    expect(host.calls('session/turnCursor')).toEqual([{ sessionId: 'a' }]);
    expect(host.calls('session/subscribe')).toEqual([{ sessionId: 'a', after: { epoch: EPOCH, seq: 2 } }]);
  });

  it('passes on status notifications, and the main-relevant stream events of the sessions it follows', async () => {
    const { feed, host, setConnected } = setup();
    await setConnected(true);
    const statuses: ChatSessionStatusEvent[] = [];
    const events: ChatStreamEvent[] = [];
    feed.onStatus(event => statuses.push(event));
    feed.onStream(event => events.push(event));
    const usage = { type: 'usage', sessionId: 'a', messageId: 'm1', usage: { inputTokens: 1, outputTokens: 1 } };

    host.notify('session/statusChanged', { event: { sessionId: 'b', status: 'needs-action' } });
    host.notify('session/event', { sessionId: 'a', seq: 4, epoch: EPOCH, event: delta('a') });
    host.notify('session/event', { sessionId: 'a', seq: 5, epoch: EPOCH, event: usage as ChatStreamEvent });
    host.notify('session/event', {
      sessionId: 'old',
      seq: 1,
      epoch: EPOCH,
      event: { ...usage, sessionId: 'old' } as ChatStreamEvent,
    });
    host.notify('session/statusChanged', { event: { sessionId: 'a', status: 'done' } }, 'remote-1');

    expect(statuses).toEqual([{ sessionId: 'b', status: 'needs-action' }]);
    expect(events).toEqual([usage]);
    expect(feed.sessionStatuses()).toContainEqual({ sessionId: 'b', status: 'needs-action' });
  });

  it('forgets every status while the connection is down and reads them again when it is back', async () => {
    const { feed, setConnected, setStatuses, availability } = setup();
    await setConnected(true);
    await setConnected(false);
    expect(feed.available()).toBe(false);
    expect(feed.sessionStatuses()).toEqual([]);

    setStatuses([{ sessionId: 'b', status: 'needs-action' }]);
    await setConnected(true);
    expect(feed.sessionStatuses()).toEqual([{ sessionId: 'b', status: 'needs-action' }]);
    expect(availability).toEqual([true, false, true]);
  });

  it('ignores a status notification that arrives before the statuses are read', async () => {
    const { feed, host } = setup();
    const statuses: ChatSessionStatusEvent[] = [];
    feed.onStatus(event => statuses.push(event));
    host.notify('session/statusChanged', { event: { sessionId: 'b', status: 'needs-action' } });
    expect(statuses).toEqual([]);
  });

  it('follows from now, and says so, when the turn start cannot be replayed twice running', async () => {
    const { host, setConnected, late, log } = setup();
    host.handle('session/subscribe', params => {
      if ((params as { after?: unknown }).after) {
        throw new HostRequestError({ code: HOST_ERROR_CODES.snapshotRequired, message: 'gone' });
      }
      return { cursor: { epoch: EPOCH, seq: 9 } };
    });
    await setConnected(true);
    expect(host.calls('session/turnCursor')).toHaveLength(2);
    expect(host.calls('session/subscribe').at(-1)).toEqual({ sessionId: 'a' });
    expect(late).toEqual(['a']);
    expect(log).not.toHaveBeenCalled();
  });

  it('follows a session again from its turn start when its connection could not resume it', async () => {
    const { host, setConnected, settle, late } = setup();
    await setConnected(true);
    host.notify('session/resyncRequired', { sessionId: 'a' });
    await settle();
    expect(host.calls('session/subscribe').at(-1)).toEqual({ sessionId: 'a', after: { epoch: EPOCH, seq: 2 } });
    expect(late).toEqual([]);
  });

  it('lets a settled session go and does not follow it again after a lost resume', async () => {
    const { feed, host, setConnected, settle } = setup();
    await setConnected(true);
    host.notify('session/statusChanged', { event: { sessionId: 'a', status: 'done' } });
    await settle();
    expect(host.calls('session/unsubscribe')).toEqual([{ sessionId: 'a' }]);
    host.notify('session/resyncRequired', { sessionId: 'a' });
    await settle();
    expect(host.calls('session/subscribe')).toHaveLength(1);
    expect(feed.followedSessions()).toEqual([]);
  });

  it("reads the sessions again, forgetting the last account's, when the host switches account", async () => {
    const { feed, host, setConnected, setStatuses, settle, availability } = setup();
    await setConnected(true);
    setStatuses([{ sessionId: 'b', status: 'needs-action' }]);
    host.notify('host/stateChanged', { account: null });
    await settle();
    expect(feed.sessionStatuses()).toEqual([{ sessionId: 'b', status: 'needs-action' }]);
    expect(host.calls('session/unsubscribe')).toEqual([{ sessionId: 'a' }]);
    expect(availability).toEqual([true, false, true]);
  });

  it('leaves a follow in flight alone when the connection asks to resync it', async () => {
    const { host, setConnected, settle } = setup();
    let answerCursor: (value: unknown) => void = () => undefined;
    host.handle('session/turnCursor', () => new Promise(resolve => (answerCursor = resolve)));
    await setConnected(true);
    host.notify('session/resyncRequired', { sessionId: 'a' });
    answerCursor({ turn: { phase: 'replying', turnStart: { epoch: EPOCH, seq: 2 }, startedAt: REPLY_STARTED_AT } });
    await settle();
    expect(host.calls('session/turnCursor')).toHaveLength(1);
    expect(host.calls('session/subscribe')).toHaveLength(1);
  });

  it('lets go of a turn that settled while its subscribe was in flight', async () => {
    const { feed, host, setConnected, settle } = setup();
    let answerSubscribe: (value: unknown) => void = () => undefined;
    host.handle('session/subscribe', () => new Promise(resolve => (answerSubscribe = resolve)));
    await setConnected(true);
    host.notify('session/statusChanged', { event: { sessionId: 'a', status: 'done' } });
    answerSubscribe({ cursor: { epoch: EPOCH, seq: 3 } });
    await settle();
    expect(feed.followedSessions()).toEqual([]);
    expect(host.calls('session/unsubscribe')).toEqual([{ sessionId: 'a' }]);
  });

  it('ignores the answer of a resync that a newer connection change replaced', async () => {
    const { feed, host, setConnected, settle } = setup();
    let answerStale: (value: unknown) => void = () => undefined;
    let reads = 0;
    host.handle('session/statuses', () => {
      reads += 1;
      if (reads === 1) return new Promise(resolve => (answerStale = resolve));
      return { statuses: [{ sessionId: 'b', status: 'needs-action' }] };
    });
    await setConnected(true);
    await setConnected(false);
    await setConnected(true);
    answerStale({ statuses: [{ sessionId: 'a', status: 'processing' }] });
    await settle();
    expect(feed.sessionStatuses()).toEqual([{ sessionId: 'b', status: 'needs-action' }]);
    expect(host.calls('session/subscribe')).not.toContainEqual(expect.objectContaining({ sessionId: 'a' }));
  });

  it('answers an approval through request/respond', async () => {
    const { feed, host, setConnected } = setup();
    await setConnected(true);
    await feed.respondToApproval('approval-1', { decision: 'once' });
    expect(host.calls('request/respond')).toEqual([
      { kind: 'approval', requestId: 'approval-1', answer: { decision: 'once' } },
    ]);
  });

  it('retries the reads when a connected host failed them, and recovers', async () => {
    const { feed, host, setConnected, timers, settle, log } = setup();
    host.handle('session/statuses', () => {
      throw new Error('busy');
    });
    await setConnected(true);
    expect(feed.available()).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('busy'));

    host.handle('session/statuses', () => ({ statuses: [] }));
    timers.shift()?.();
    await settle();
    expect(feed.available()).toBe(true);
  });
});
