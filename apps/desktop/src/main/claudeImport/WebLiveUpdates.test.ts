import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LIVE_REPLY_WRITE_MS,
  MAX_WATCHED,
  WATCH_LINGER_MS,
  WebLiveUpdates,
  type WebLiveUpdatesDeps,
} from './WebLiveUpdates';

const frame = (notebookId: string, questId: string, status: string, reply = '') =>
  JSON.stringify({ action: 'streamed_chat_completion', quest: { id: questId, sessionId: notebookId, status, reply } });

function setup(overrides: Partial<WebLiveUpdatesDeps> = {}) {
  const replying = new Set<string>();
  const deps = {
    socket: { start: vi.fn(), stop: vi.fn(), wake: vi.fn() },
    notebookOf: vi.fn(async (sessionId: string) => (sessionId.startsWith('bw-') ? sessionId.slice(3) : null)),
    isReplying: (sessionId: string) => replying.has(sessionId),
    refreshNotebook: vi.fn(async () => undefined),
    writeLiveReply: vi.fn(async () => undefined),
    logger: { warn: vi.fn() },
    ...overrides,
  } satisfies WebLiveUpdatesDeps;
  return { live: new WebLiveUpdates(deps), deps, replying };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('WebLiveUpdates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens the socket only for a synced web chat', async () => {
    const { live, deps } = setup();
    await live.watch('local-chat');
    expect(deps.socket.start).not.toHaveBeenCalled();
    await live.watch('bw-nb1');
    expect(deps.socket.start).toHaveBeenCalled();
    expect(live.isWatching('nb1')).toBe(true);
  });

  it('catches every watched chat up once on each socket open', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    live.onSocketOpen();
    await flush();
    expect(deps.refreshNotebook).toHaveBeenCalledTimes(1);
    expect(deps.refreshNotebook).toHaveBeenCalledWith('nb1', 'bw-nb1');
    live.onSocketOpen();
    await flush();
    expect(deps.refreshNotebook).toHaveBeenCalledTimes(2);
  });

  it('drops frames of notebooks that are not watched', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    live.onSocketMessage(frame('other', 'q1', 'running', 'hi'));
    live.onSocketMessage('pong');
    await vi.advanceTimersByTimeAsync(LIVE_REPLY_WRITE_MS * 2);
    expect(deps.refreshNotebook).not.toHaveBeenCalled();
    expect(deps.writeLiveReply).not.toHaveBeenCalled();
  });

  it('re-reads a turn once when first seen and once when it settles, writing the reply between from frames', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    live.onSocketMessage(frame('nb1', 'q1', 'running'));
    live.onSocketMessage(frame('nb1', 'q1', 'running', 'Hel'));
    live.onSocketMessage(frame('nb1', 'q1', 'running', 'Hello'));
    await flush();
    expect(deps.refreshNotebook).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LIVE_REPLY_WRITE_MS);
    // Throttled: the latest text only, once.
    expect(deps.writeLiveReply).toHaveBeenCalledTimes(1);
    expect(deps.writeLiveReply).toHaveBeenCalledWith('bw-nb1', 'q1', expect.objectContaining({ reply: 'Hello' }));

    live.onSocketMessage(frame('nb1', 'q1', 'done', 'Hello there'));
    await flush();
    expect(deps.refreshNotebook).toHaveBeenCalledTimes(2);
  });

  it('writes a frame that has generated media but no text yet', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    const quest = { id: 'q1', sessionId: 'nb1', status: 'running', reply: '', images: ['cat.png'] };
    live.onSocketMessage(JSON.stringify({ action: 'streamed_chat_completion', quest }));
    await vi.advanceTimersByTimeAsync(LIVE_REPLY_WRITE_MS);
    expect(deps.writeLiveReply).toHaveBeenCalledWith('bw-nb1', 'q1', quest);
  });

  it('writes nothing for a frame with neither text nor parts', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    live.onSocketMessage(frame('nb1', 'q1', 'running'));
    await vi.advanceTimersByTimeAsync(LIVE_REPLY_WRITE_MS * 2);
    expect(deps.writeLiveReply).not.toHaveBeenCalled();
  });

  it('ignores a late running frame after the quest settled, so the final reply is not overwritten', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    live.onSocketMessage(frame('nb1', 'q1', 'running', 'partial'));
    live.onSocketMessage(frame('nb1', 'q1', 'done', 'final'));
    live.onSocketMessage(frame('nb1', 'q1', 'running', 'partial'));
    await vi.advanceTimersByTimeAsync(LIVE_REPLY_WRITE_MS * 3);
    expect(deps.writeLiveReply).not.toHaveBeenCalled();
    // First sight and settle; the late frame asks for nothing.
    expect(deps.refreshNotebook).toHaveBeenCalledTimes(2);
  });

  it('leaves a turn Desktop is running to its own stream', async () => {
    const { live, deps, replying } = setup();
    await live.watch('bw-nb1');
    replying.add('bw-nb1');
    live.onSocketMessage(frame('nb1', 'q1', 'running', 'hi'));
    live.onSocketMessage(frame('nb1', 'q1', 'done', 'hi'));
    live.onSocketOpen();
    await vi.advanceTimersByTimeAsync(LIVE_REPLY_WRITE_MS * 2);
    expect(deps.refreshNotebook).not.toHaveBeenCalled();
    expect(deps.writeLiveReply).not.toHaveBeenCalled();
  });

  it('still marks a quest settled when its done frame arrives during a Desktop turn', async () => {
    const { live, deps, replying } = setup();
    await live.watch('bw-nb1');
    replying.add('bw-nb1');
    live.onSocketMessage(frame('nb1', 'q1', 'done', 'final'));
    replying.delete('bw-nb1');
    live.onSocketMessage(frame('nb1', 'q1', 'running', 'partial'));
    await vi.advanceTimersByTimeAsync(LIVE_REPLY_WRITE_MS * 3);
    expect(deps.writeLiveReply).not.toHaveBeenCalled();
    expect(deps.refreshNotebook).not.toHaveBeenCalled();
  });

  it('keeps one read in flight per notebook and runs one more for any asked during it', async () => {
    let release: () => void = () => undefined;
    const refreshNotebook = vi.fn(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    const { live } = setup({ refreshNotebook });
    await live.watch('bw-nb1');
    live.onSocketOpen();
    live.onSocketMessage(frame('nb1', 'q1', 'running'));
    live.onSocketMessage(frame('nb1', 'q1', 'done'));
    live.onSocketMessage(frame('nb1', 'q2', 'running'));
    await flush();
    expect(refreshNotebook).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(refreshNotebook).toHaveBeenCalledTimes(2);
    release();
    await flush();
    expect(refreshNotebook).toHaveBeenCalledTimes(2);
  });

  it('waits for a live write in progress before re-reading', async () => {
    const order: string[] = [];
    let finishWrite: () => void = () => undefined;
    const { live } = setup({
      writeLiveReply: vi.fn(
        () =>
          new Promise<void>(resolve => {
            order.push('write-start');
            finishWrite = () => {
              order.push('write-end');
              resolve();
            };
          })
      ),
      refreshNotebook: vi.fn(async () => {
        order.push('refresh');
      }),
    });
    await live.watch('bw-nb1');
    live.onSocketMessage(frame('nb1', 'q1', 'running', 'partial'));
    await flush();
    order.length = 0;
    await vi.advanceTimersByTimeAsync(LIVE_REPLY_WRITE_MS);
    live.onSocketMessage(frame('nb1', 'q1', 'done', 'final'));
    await flush();
    expect(order).toEqual(['write-start']);
    finishWrite();
    await flush();
    expect(order).toEqual(['write-start', 'write-end', 'refresh']);
  });

  it('keeps a chat watched for a while after it is left, then closes the socket', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    await live.watch(null);
    expect(deps.socket.stop).not.toHaveBeenCalled();
    expect(live.isWatching('nb1')).toBe(true);
    await vi.advanceTimersByTimeAsync(WATCH_LINGER_MS);
    expect(live.isWatching('nb1')).toBe(false);
    expect(deps.socket.stop).toHaveBeenCalled();
  });

  it('watches at most a few chats, never dropping the open one', async () => {
    const { live } = setup();
    for (let index = 1; index <= MAX_WATCHED + 2; index++) await live.watch(`bw-nb${index}`);
    expect(live.isWatching('nb1')).toBe(false);
    expect(live.isWatching(`nb${MAX_WATCHED + 2}`)).toBe(true);
    const watched = Array.from({ length: MAX_WATCHED + 2 }, (_, index) => live.isWatching(`nb${index + 1}`));
    expect(watched.filter(Boolean)).toHaveLength(MAX_WATCHED);
  });

  it('drops a slow lookup for a chat already left', async () => {
    let resolve: (value: string | null) => void = () => undefined;
    const notebookOf = vi.fn((sessionId: string) =>
      sessionId === 'bw-slow' ? new Promise<string | null>(done => (resolve = done)) : Promise.resolve(null)
    );
    const { live, deps } = setup({ notebookOf });
    const pending = live.watch('bw-slow');
    await live.watch('local-chat');
    resolve('slow');
    await pending;
    expect(live.isWatching('slow')).toBe(false);
    expect(deps.socket.start).not.toHaveBeenCalled();
  });

  it('reset forgets every chat and closes the socket', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    live.reset();
    expect(live.isWatching('nb1')).toBe(false);
    expect(deps.socket.stop).toHaveBeenCalled();
  });

  it('wakes a socket that gave up when a synced chat is opened', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    vi.mocked(deps.socket.wake).mockClear();
    await live.watch('bw-nb2');
    expect(deps.socket.wake).toHaveBeenCalledTimes(1);
    await live.watch('local-chat');
    expect(deps.socket.wake).toHaveBeenCalledTimes(1);
  });

  it('resume follows the chat that stayed on screen through suspend', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    live.suspend();
    expect(live.isWatching('nb1')).toBe(false);
    expect(deps.socket.stop).toHaveBeenCalled();
    vi.mocked(deps.socket.start).mockClear();
    await live.resume();
    expect(live.isWatching('nb1')).toBe(true);
    expect(deps.socket.start).toHaveBeenCalled();
  });

  it('remembers settled quests through suspend and resume', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    live.onSocketMessage(frame('nb1', 'q1', 'done', 'final'));
    live.suspend();
    await live.resume();
    vi.mocked(deps.writeLiveReply).mockClear();
    live.onSocketMessage(frame('nb1', 'q1', 'running', 'partial'));
    await vi.advanceTimersByTimeAsync(LIVE_REPLY_WRITE_MS * 3);
    expect(deps.writeLiveReply).not.toHaveBeenCalled();
  });

  it('resume follows a chat opened while suspended', async () => {
    let syncOn = true;
    const { live } = setup({
      notebookOf: vi.fn(async (sessionId: string) =>
        syncOn && sessionId.startsWith('bw-') ? sessionId.slice(3) : null
      ),
    });
    await live.watch('bw-nb1');
    live.suspend();
    syncOn = false;
    await live.watch('bw-nb2');
    expect(live.isWatching('nb2')).toBe(false);
    syncOn = true;
    await live.resume();
    expect(live.isWatching('nb2')).toBe(true);
    expect(live.isWatching('nb1')).toBe(false);
  });

  it('resume after reset follows nothing', async () => {
    const { live, deps } = setup();
    await live.watch('bw-nb1');
    live.reset();
    vi.mocked(deps.socket.start).mockClear();
    await live.resume();
    expect(live.isWatching('nb1')).toBe(false);
    expect(deps.socket.start).not.toHaveBeenCalled();
  });
});
