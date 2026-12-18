import type { ChatSession, ChatSessionSummary } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MESSAGE_SEARCH_DEFAULT } from '@shared/messageSearch';
import { MessageIndexer, type IndexingProgress, type MessageIndexerDeps } from './MessageIndexer';
import type { MessageSearchPreferenceValue } from './messageSearchPreference';

const summary = (id: string, updatedAt: string) => ({ id, updatedAt }) as ChatSessionSummary;
const session = (id: string) => ({ id, messages: [] }) as unknown as ChatSession;

function harness(options: { summaries?: ChatSessionSummary[]; stored?: MessageSearchPreferenceValue } = {}) {
  let scope: string | null = 'acct';
  let revision = 0;
  let preference: MessageSearchPreferenceValue = options.stored ?? { messageSearch: true };
  const captured: string[][] = [];
  const progress: IndexingProgress[] = [];
  const history = {
    scopeKey: () => scope,
    revision: () => revision,
    captureMany: vi.fn((sessions: readonly ChatSession[]) => {
      captured.push(sessions.map(item => item.id));
    }),
    staleSessionIds: vi.fn((_scope: string | null, items: readonly { id: string }[]) => items.map(item => item.id)),
    removeKind: vi.fn(() => {
      revision += 1;
    }),
    removeSession: vi.fn(),
    searchMessages: vi.fn(() => []),
  };
  const deps: MessageIndexerDeps = {
    history: history as unknown as MessageIndexerDeps['history'],
    store: {
      list: async () => [...(options.summaries ?? [])],
      get: async id => session(id),
    },
    preference: {
      current: () => preference,
      update: async patch => {
        preference = { ...preference, ...patch };
        return preference;
      },
    },
    progress: value => progress.push(value),
    stateChanged: vi.fn(),
    warn: vi.fn(),
  };
  return {
    indexer: new MessageIndexer(deps),
    history,
    deps,
    captured,
    progress,
    moveScope: (next: string | null) => {
      scope = next;
    },
    clearHistory: () => {
      revision += 1;
    },
  };
}

describe('MessageIndexer', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  it('backfills only stale chats, newest first, and reports progress to the end', async () => {
    const { indexer, history, captured, progress } = harness({
      summaries: [summary('old', '2026-01-01'), summary('new', '2026-03-01'), summary('mid', '2026-02-01')],
    });
    history.staleSessionIds.mockImplementation((_scope, items) =>
      items.filter(item => item.id !== 'mid').map(item => item.id)
    );
    await indexer.backfill();
    expect(captured).toEqual([['new', 'old']]);
    expect(progress).toEqual([
      { done: 0, total: 2 },
      { done: 2, total: 2 },
    ]);
  });

  it('stays silent when nothing is stale', async () => {
    const { indexer, history, progress } = harness({ summaries: [summary('a', '2026-01-01')] });
    history.staleSessionIds.mockReturnValue([]);
    await indexer.backfill();
    expect(history.captureMany).not.toHaveBeenCalled();
    expect(progress).toEqual([]);
  });

  it('abandons a backfill whose scope changed mid-run and still ends its progress', async () => {
    const summaries = Array.from({ length: 30 }, (_, index) => summary(`s${index}`, `2026-01-${10 + index}`));
    const h = harness({ summaries });
    h.history.captureMany.mockImplementation(() => h.moveScope('other'));
    await h.indexer.backfill();
    expect(h.history.captureMany).toHaveBeenCalledTimes(1);
    expect(h.progress.at(-1)).toEqual({ done: 30, total: 30 });
  });

  it('backfills again on the next search after local history is cleared', async () => {
    const h = harness({ summaries: [summary('a', '2026-01-01')] });
    await h.indexer.backfill();
    h.indexer.search('moon', 'chat');
    await vi.waitFor(() => expect(h.captured).toEqual([['a']]));
    h.clearHistory();
    h.indexer.search('moon', 'chat');
    await vi.waitFor(() => expect(h.captured).toEqual([['a'], ['a']]));
  });

  it('runs another pass when message search goes off and on under a running backfill', async () => {
    const h = harness({ summaries: [summary('a', '2026-01-01')] });
    let release = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const list = h.deps.store.list;
    h.deps.store.list = async () => {
      await gate;
      return list();
    };
    const run = h.indexer.backfill();
    await h.indexer.set({ enabled: false });
    await h.indexer.set({ enabled: true });
    release();
    await run;
    expect(h.captured).toEqual([['a']]);
    expect(h.progress.at(-1)).toEqual({ done: 1, total: 1 });
  });

  it('does nothing while the preference is off', async () => {
    const h = harness({ summaries: [summary('a', '2026-01-01')], stored: {} });
    expect(MESSAGE_SEARCH_DEFAULT).toBe(false);
    await h.indexer.backfill();
    h.indexer.written(session('a'), 'acct');
    vi.runAllTimers();
    expect(h.history.captureMany).not.toHaveBeenCalled();
    expect(h.indexer.search('moon', 'chat').messages).toEqual([]);
    expect(h.history.searchMessages).toHaveBeenCalledWith('moon', { mode: 'chat', kinds: ['page'], limit: undefined });
  });

  it('coalesces writes per chat and drops one from another scope', () => {
    const h = harness();
    h.indexer.written(session('a'), 'acct');
    h.indexer.written(session('a'), 'acct');
    h.indexer.written(session('b'), 'elsewhere');
    vi.advanceTimersByTime(1000);
    expect(h.captured).toEqual([['a']]);
  });

  it('forgets indexed messages when turned off and backfills when turned on', async () => {
    const h = harness({ summaries: [summary('a', '2026-01-01')] });
    const off = await h.indexer.set({ enabled: false });
    expect(off).toEqual({ enabled: false, explicit: true, nudgeDismissed: false });
    expect(h.history.removeKind).toHaveBeenCalledWith('session');
    expect(h.deps.stateChanged).toHaveBeenCalledWith(off);

    await h.indexer.set({ enabled: true });
    await vi.waitFor(() => expect(h.captured).toEqual([['a']]));
  });

  it('dismissing the nudge leaves the preference unset', async () => {
    const h = harness({ stored: {} });
    await expect(h.indexer.set({ nudgeDismissed: true })).resolves.toEqual({
      enabled: false,
      explicit: false,
      nudgeDismissed: true,
    });
    expect(h.history.removeKind).not.toHaveBeenCalled();
  });

  it('never indexes a temporary chat', () => {
    const h = harness();
    h.indexer.written({ ...session('t'), temporary: true } as ChatSession, 'acct');
    h.indexer.written(session('a'), 'acct');
    vi.advanceTimersByTime(1000);
    expect(h.captured).toEqual([['a']]);
  });

  it('drops a write still waiting to be indexed when its chat is deleted', () => {
    const h = harness();
    h.indexer.written(session('a'), 'acct');
    h.indexer.removed('a', 'acct');
    vi.advanceTimersByTime(1000);
    expect(h.captured).toEqual([]);
  });

  it('removes a deleted chat from its own scope', () => {
    const h = harness();
    h.indexer.removed('a', 'acct');
    expect(h.history.removeSession).toHaveBeenCalledWith('a', 'acct');
  });
});
