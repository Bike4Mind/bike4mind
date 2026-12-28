import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { IChatHistoryItem } from '@bike4mind/common';
import { useStreamingMessageMerge } from '../useStreamingMessageMerge';
import type { IChatCompletion } from '@client/app/hooks/useSubscribeChatCompletion';
import { isChatCompletionActiveFor } from '@client/app/hooks/chatCompletionState';

const invalidateQueries = vi.fn();
const resetStreaming = vi.fn();
const checkQuestTimeout = vi.fn();
const updateAllQueryData = vi.fn();
const queryClient = { invalidateQueries };

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => queryClient,
}));

vi.mock('@client/app/hooks/useStreamingState', () => ({
  useStreamingState: (selector: (s: { resetStreaming: typeof resetStreaming }) => unknown) =>
    selector({ resetStreaming }),
}));

vi.mock('@client/app/utils/sessionsAPICalls', () => ({
  checkQuestTimeout: (...args: unknown[]) => checkQuestTimeout(...args),
}));

vi.mock('@client/app/utils/react-query', () => ({
  updateAllQueryData: (...args: unknown[]) => updateAllQueryData(...args),
}));

const SESSION_ID = 'session-1';

// Minimal quest builder - only the fields the merge logic reads.
function makeQuest(overrides: Partial<IChatHistoryItem> = {}): IChatHistoryItem {
  return {
    id: 'q1',
    sessionId: SESSION_ID,
    prompt: 'hello',
    replies: ['answer'],
    status: 'done',
    type: 'message',
    timestamp: Date.now(),
    ...overrides,
  } as unknown as IChatHistoryItem;
}

function makeChatCompletion(overrides: Partial<IChatCompletion> = {}): IChatCompletion {
  return { completed: false, stopped: false, ...overrides } as IChatCompletion;
}

// chatCompletion.quest is a structurally-loose streamed shape; build it via cast.
function makeStreamQuest(overrides: Record<string, unknown> = {}): IChatCompletion['quest'] {
  return {
    id: 'q1',
    sessionId: SESSION_ID,
    prompt: 'hello',
    replies: ['streamed token'],
    status: 'running',
    ...overrides,
  } as unknown as IChatCompletion['quest'];
}

const setChatCompletion = vi.fn();

function baseParams(over: Partial<Parameters<typeof useStreamingMessageMerge>[0]> = {}) {
  return {
    sessionId: SESSION_ID,
    viewerId: 'me',
    flattenQuests: [] as IChatHistoryItem[],
    chatCompletion: makeChatCompletion(),
    setChatCompletion,
    ...over,
  };
}

describe('useStreamingMessageMerge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns no streaming data when idle (no quest, nothing running)', () => {
    const { result } = renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [makeQuest()] })));

    expect(result.current.streamingMessageData).toBeNull();
    expect(result.current.activeStreamingQuestId).toBeNull();
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.showOptimisticSpinner).toBe(false);
  });

  it('merges streaming replies/status over the cached quest (Case 1)', () => {
    const cached = makeQuest({ id: 'q1', status: 'running', replies: [] });
    const chatCompletion = makeChatCompletion({
      quest: makeStreamQuest({ id: 'q1', replies: ['partial reply'], status: 'running' }),
    });

    const { result } = renderHook(() =>
      useStreamingMessageMerge(baseParams({ flattenQuests: [cached], chatCompletion }))
    );

    expect(result.current.streamingMessageData?.id).toBe('q1');
    expect(result.current.streamingMessageData?.replies).toEqual(['partial reply']);
    expect(result.current.activeStreamingQuestId).toBe('q1');
    expect(result.current.isStreaming).toBe(true);
  });

  it('shallow-merges streaming promptMeta over the base quest', () => {
    const cached = makeQuest({
      id: 'q1',
      status: 'running',
      replies: [],
      // base carries fields the stream chunk does not
      promptMeta: { context: 'base-context', model: 'gpt' } as IChatHistoryItem['promptMeta'],
    });
    const chatCompletion = makeChatCompletion({
      quest: makeStreamQuest({ id: 'q1', promptMeta: { citables: ['c1'] } }),
    });

    const { result } = renderHook(() =>
      useStreamingMessageMerge(baseParams({ flattenQuests: [cached], chatCompletion }))
    );

    expect(result.current.streamingMessageData?.promptMeta).toEqual({
      context: 'base-context',
      model: 'gpt',
      citables: ['c1'],
    });
  });

  describe('turnTiming', () => {
    const liveTiming = {
      queueMs: 100,
      semaphoreWaitMs: 0,
      retries: [{ reason: 'stream_idle_timeout', delayMs: 3500, model: 'm', at: new Date() }],
      fallbackHops: 0,
    };

    it('overlays a retry that arrived after the first frame onto the cached quest', () => {
      // The cache holds the first frame, which predates any retry.
      const cached = makeQuest({ id: 'q1', status: 'running', replies: [] });
      const chatCompletion = makeChatCompletion({ quest: makeStreamQuest({ id: 'q1', turnTiming: liveTiming }) });

      const { result } = renderHook(() =>
        useStreamingMessageMerge(baseParams({ flattenQuests: [cached], chatCompletion }))
      );

      expect(result.current.streamingMessageData?.turnTiming?.retries).toHaveLength(1);
    });

    it('carries it on the fallback path, before the quest is cached', () => {
      const chatCompletion = makeChatCompletion({ quest: makeStreamQuest({ id: 'q1', turnTiming: liveTiming }) });

      const { result } = renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [], chatCompletion })));

      expect(result.current.streamingMessageData?.turnTiming?.retries).toHaveLength(1);
    });
  });

  describe('videoJobIds', () => {
    const mergedJobIds = (quest: IChatCompletion['quest'], cached: IChatHistoryItem[]) => {
      const { result } = renderHook(() =>
        useStreamingMessageMerge(baseParams({ chatCompletion: makeChatCompletion({ quest }), flattenQuests: cached }))
      );
      return result.current.streamingMessageData?.videoJobIds;
    };

    it('takes the frame list when it extends the cached one', () => {
      const cached = [makeQuest({ status: 'running', videoJobIds: ['a'] })];
      expect(mergedJobIds(makeStreamQuest({ videoJobIds: ['a', 'b'] }), cached)).toEqual(['a', 'b']);
    });

    it('keeps the cached list when a frame omits the field', () => {
      const cached = [makeQuest({ status: 'running', videoJobIds: ['a'] })];
      expect(mergedJobIds(makeStreamQuest(), cached)).toEqual(['a']);
    });

    it('uses the frame list when the quest is not cached yet', () => {
      expect(mergedJobIds(makeStreamQuest({ videoJobIds: ['a'] }), [])).toEqual(['a']);
    });
  });

  describe('generationJobs', () => {
    const music = { id: 'm1', kind: 'music' } as const;
    const video = { id: 'v1', kind: 'video' } as const;
    const mergedJobs = (quest: IChatCompletion['quest'], cached: IChatHistoryItem[]) => {
      const { result } = renderHook(() =>
        useStreamingMessageMerge(baseParams({ chatCompletion: makeChatCompletion({ quest }), flattenQuests: cached }))
      );
      return result.current.streamingMessageData?.generationJobs;
    };

    it('takes the frame list when it extends the cached one', () => {
      const cached = [makeQuest({ status: 'running', generationJobs: [video] })];
      expect(mergedJobs(makeStreamQuest({ generationJobs: [video, music] }), cached)).toEqual([video, music]);
    });

    it('keeps the cached list when a frame omits the field', () => {
      const cached = [makeQuest({ status: 'running', generationJobs: [music] })];
      expect(mergedJobs(makeStreamQuest(), cached)).toEqual([music]);
    });

    it('uses the frame list when the quest is not cached yet', () => {
      expect(mergedJobs(makeStreamQuest({ generationJobs: [music] }), [])).toEqual([music]);
    });
  });

  it('does not bleed a quest from a different session', () => {
    const chatCompletion = makeChatCompletion({
      quest: makeStreamQuest({ id: 'qX', sessionId: 'other-session' }),
    });

    const { result } = renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [], chatCompletion })));

    expect(result.current.streamingMessageData).toBeNull();
  });

  it('hands off to ChatHistory once a completed quest is present as done (fast-completion guard)', () => {
    const done = makeQuest({ id: 'q1', status: 'done', replies: ['final'] });
    const chatCompletion = makeChatCompletion({
      completed: true,
      quest: makeStreamQuest({ id: 'q1', status: 'done', replies: ['final'] }),
    });

    const { result } = renderHook(() =>
      useStreamingMessageMerge(baseParams({ flattenQuests: [done], chatCompletion }))
    );

    expect(result.current.streamingMessageData).toBeNull();
  });

  it('falls back to chatCompletion.quest when React Query has not loaded it yet', () => {
    const chatCompletion = makeChatCompletion({
      quest: makeStreamQuest({ id: 'q-fresh', replies: ['early token'], status: 'running' }),
    });

    const { result } = renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [], chatCompletion })));

    expect(result.current.streamingMessageData?.id).toBe('q-fresh');
    expect(result.current.streamingMessageData?.replies).toEqual(['early token']);
    expect(result.current.isStreaming).toBe(true);
  });

  it('renders the latest running quest when streaming has not started (Case 2)', () => {
    const running = makeQuest({ id: 'q-run', status: 'running', replies: [] });

    const { result } = renderHook(() =>
      useStreamingMessageMerge(baseParams({ flattenQuests: [running, makeQuest({ id: 'q-old' })] }))
    );

    expect(result.current.streamingMessageData?.id).toBe('q-run');
    expect(result.current.isStreaming).toBe(true);
  });

  it('shows the optimistic spinner when a running quest is present but no streaming data resolves', () => {
    // chatCompletion.quest belongs to a different session -> streamingMessageData null,
    // while the newest cached quest is still running -> spinner should show.
    const running = makeQuest({ id: 'q-run', status: 'running', replies: [] });
    const chatCompletion = makeChatCompletion({
      quest: makeStreamQuest({ id: 'q-other', sessionId: 'other-session' }),
    });

    const { result } = renderHook(() =>
      useStreamingMessageMerge(baseParams({ flattenQuests: [running], chatCompletion }))
    );

    expect(result.current.streamingMessageData).toBeNull();
    expect(result.current.showOptimisticSpinner).toBe(true);
  });

  it('invalidates the quest query after 10s when a running quest never streams', () => {
    vi.useFakeTimers();
    const running = makeQuest({ id: 'q-run', status: 'running', replies: [] });

    renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [running] })));

    expect(invalidateQueries).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['quests', 'session', SESSION_ID],
    });
  });

  it('recovers a quest whose held completion belongs to a real session while the view is optimistic', async () => {
    vi.useFakeTimers();
    const running = makeQuest({ id: 'q1', status: 'running', replies: [] });
    const chatCompletion = makeChatCompletion({
      completed: true,
      quest: makeStreamQuest({ id: 'q1', sessionId: 'real', status: 'done' }),
    });
    checkQuestTimeout.mockResolvedValue(makeQuest({ id: 'q1', sessionId: 'real', status: 'done' }));

    const { result } = renderHook(() =>
      useStreamingMessageMerge(
        baseParams({ sessionId: 'optimistic-session-1', flattenQuests: [running], chatCompletion })
      )
    );

    expect(result.current.streamingMessageData).toBeNull();
    expect(result.current.showOptimisticSpinner).toBe(true);

    await vi.advanceTimersByTimeAsync(20_000);

    expect(checkQuestTimeout).toHaveBeenCalledWith('q1');
    expect(updateAllQueryData).toHaveBeenCalledWith(
      expect.anything(),
      'quests',
      'write',
      expect.objectContaining({ id: 'q1' }),
      {
        keysAllowedToCreate: [
          ['quests', 'session', 'optimistic-session-1'],
          ['quests', 'session', 'real'],
        ],
      }
    );
    expect(setChatCompletion).toHaveBeenCalledWith({ quest: undefined, completed: true, stopped: false });
  });

  it('runs the 10s safety valve when the held quest is a finished earlier one', () => {
    vi.useFakeTimers();
    const running = makeQuest({ id: 'q1', status: 'running', replies: [] });
    const chatCompletion = makeChatCompletion({
      completed: true,
      quest: makeStreamQuest({ id: 'q0', status: 'done' }),
    });

    renderHook(() =>
      useStreamingMessageMerge(
        baseParams({ flattenQuests: [running, makeQuest({ id: 'q0', status: 'done' })], chatCompletion })
      )
    );
    vi.advanceTimersByTime(10_000);

    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['quests', 'session', SESSION_ID] });
  });

  it('does not run the 10s safety valve once streaming data has arrived', () => {
    vi.useFakeTimers();
    const cached = makeQuest({ id: 'q1', status: 'running', replies: [] });
    const chatCompletion = makeChatCompletion({ quest: makeStreamQuest({ id: 'q1' }) });

    renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [cached], chatCompletion })));

    vi.advanceTimersByTime(10_000);
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it('clears the pending 10s safety valve when the running quest resolves before it fires', () => {
    vi.useFakeTimers();
    const running = makeQuest({ id: 'q-run', status: 'running', replies: [] });

    const { rerender } = renderHook(params => useStreamingMessageMerge(params), {
      initialProps: baseParams({ flattenQuests: [running] }),
    });

    // Advance partway - timer is pending but has not fired yet.
    vi.advanceTimersByTime(5_000);
    expect(invalidateQueries).not.toHaveBeenCalled();

    // Quest resolves to done before the 10s mark - the effect cleanup must cancel the timer.
    const done = makeQuest({ id: 'q-run', status: 'done', replies: ['answer'] });
    rerender(baseParams({ flattenQuests: [done] }));

    vi.advanceTimersByTime(10_000);
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it('recovers a timed-out (done+error) quest via the check-timeout poll', async () => {
    vi.useFakeTimers();
    checkQuestTimeout.mockResolvedValue({ id: 'q1', status: 'done', type: 'error' });

    const running = makeQuest({ id: 'q1', status: 'running', replies: [], timestamp: Date.now() });
    const chatCompletion = makeChatCompletion({ quest: makeStreamQuest({ id: 'q1', replies: [], status: 'running' }) });

    renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [running], chatCompletion })));

    // advanceTimersByTimeAsync flushes the poll interval AND the awaited async callback chain.
    await vi.advanceTimersByTimeAsync(20_000);

    expect(checkQuestTimeout).toHaveBeenCalledWith('q1');
    expect(updateAllQueryData).toHaveBeenCalled();
    expect(setChatCompletion).toHaveBeenCalledWith({ quest: undefined, completed: true, stopped: false });
    expect(resetStreaming).toHaveBeenCalledWith(SESSION_ID);
  });

  it('keeps the 20s poll cadence when the held completion object changes', async () => {
    vi.useFakeTimers();
    checkQuestTimeout.mockResolvedValue({ id: 'q1', status: 'done', type: 'error' });

    const running = makeQuest({ id: 'q1', status: 'running', replies: [], timestamp: Date.now() });
    const first = makeChatCompletion({ quest: makeStreamQuest({ id: 'q1', replies: [], status: 'running' }) });

    const { rerender } = renderHook(params => useStreamingMessageMerge(params), {
      initialProps: baseParams({ flattenQuests: [running], chatCompletion: first }),
    });

    await vi.advanceTimersByTimeAsync(15_000);

    const second = makeChatCompletion({ quest: makeStreamQuest({ id: 'q1', replies: [], status: 'running' }) });
    rerender(baseParams({ flattenQuests: [running], chatCompletion: second }));
    expect(checkQuestTimeout).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(checkQuestTimeout).toHaveBeenCalledWith('q1');
  });

  it('recovers a successfully-completed quest whose terminal WebSocket frame was lost', async () => {
    vi.useFakeTimers();
    // The generation finished on the server (status 'done', images present) but the client never
    // saw the terminal frame. The poll picks up the authoritative done state and hands it off.
    checkQuestTimeout.mockResolvedValue({ id: 'q1', status: 'done', type: 'message', images: ['dog.png'] });

    const running = makeQuest({ id: 'q1', status: 'running', replies: [], timestamp: Date.now() });
    const chatCompletion = makeChatCompletion({ quest: makeStreamQuest({ id: 'q1', replies: [], status: 'running' }) });

    renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [running], chatCompletion })));

    await vi.advanceTimersByTimeAsync(20_000);

    expect(updateAllQueryData).toHaveBeenCalled();
    expect(setChatCompletion).toHaveBeenCalledWith({ quest: undefined, completed: true, stopped: false });
    expect(resetStreaming).toHaveBeenCalledWith(SESSION_ID);
  });

  it('keeps polling (no handoff) while the server still reports the quest running', async () => {
    vi.useFakeTimers();
    // A live render: the backend heartbeat keeps the DB quest 'running', so check-timeout returns
    // it as-is. The client must not tear down the streaming view - it keeps polling.
    checkQuestTimeout.mockResolvedValue({ id: 'q1', status: 'running', type: 'message' });

    const running = makeQuest({ id: 'q1', status: 'running', replies: [], timestamp: Date.now() });
    const chatCompletion = makeChatCompletion({ quest: makeStreamQuest({ id: 'q1', replies: [], status: 'running' }) });

    renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [running], chatCompletion })));

    await vi.advanceTimersByTimeAsync(60_000);

    // Polled repeatedly (3 ticks over 60s) but never handed off.
    expect(checkQuestTimeout.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(setChatCompletion).not.toHaveBeenCalled();
    expect(resetStreaming).not.toHaveBeenCalled();
  });

  it('recovers a reply-bearing running quest whose terminal frame was lost (#313 chat image path)', async () => {
    vi.useFakeTimers();
    // The chat image_generation tool streams preamble text before the tool runs, so the stuck quest
    // has replies. The server recovers it (heartbeat stale >120s -> flipped to done, images
    // preserved). The poll MUST fire despite the replies and hand it off - the old empty-replies
    // gate is exactly what left this path stuck on an eternal "Running..." spinner.
    checkQuestTimeout.mockResolvedValue({
      id: 'q1',
      status: 'done',
      type: 'message',
      replies: ['Here is your dog:'],
      images: ['dog.png'],
    });

    const chatCompletion = makeChatCompletion({
      quest: makeStreamQuest({ id: 'q1', replies: ['Here is your dog:'], status: 'running' }),
    });

    renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [], chatCompletion })));

    await vi.advanceTimersByTimeAsync(20_000);

    expect(checkQuestTimeout).toHaveBeenCalledWith('q1');
    expect(updateAllQueryData).toHaveBeenCalled();
    expect(setChatCompletion).toHaveBeenCalledWith({ quest: undefined, completed: true, stopped: false });
    expect(resetStreaming).toHaveBeenCalledWith(SESSION_ID);
  });

  it('does not tear down a live reply-bearing quest the server still reports running', async () => {
    vi.useFakeTimers();
    // A legitimately-streaming chat with partial text: its heartbeat keeps the DB quest fresh, so
    // check-timeout returns it as 'running'. Polling is fine; tearing it down is not.
    checkQuestTimeout.mockResolvedValue({ id: 'q1', status: 'running', type: 'message', replies: ['partial'] });

    const chatCompletion = makeChatCompletion({
      quest: makeStreamQuest({ id: 'q1', replies: ['partial'], status: 'running' }),
    });

    renderHook(() => useStreamingMessageMerge(baseParams({ flattenQuests: [], chatCompletion })));

    await vi.advanceTimersByTimeAsync(60_000);

    expect(checkQuestTimeout.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(setChatCompletion).not.toHaveBeenCalled();
    expect(resetStreaming).not.toHaveBeenCalled();
  });

  describe('reconciling a held quest the cache already shows ended', () => {
    const applyUpdater = (): IChatCompletion => {
      const updater = setChatCompletion.mock.calls.at(-1)?.[0] as (prev: IChatCompletion) => IChatCompletion;
      return updater(makeChatCompletion({ quest: makeStreamQuest(), statusMessage: 'Running...' }));
    };

    it('completes the turn when the refetched cache reads the held quest terminal', () => {
      renderHook(() =>
        useStreamingMessageMerge(
          baseParams({
            chatCompletion: makeChatCompletion({ quest: makeStreamQuest(), statusMessage: 'Running...' }),
            flattenQuests: [makeQuest({ status: 'stopped' })],
          })
        )
      );

      const next = applyUpdater();
      expect(next.completed).toBe(true);
      expect(next.statusMessage).toBeUndefined();
      expect(next.quest?.status).toBe('stopped');
    });

    it('leaves a held quest alone while the cache still reads it running', () => {
      renderHook(() =>
        useStreamingMessageMerge(
          baseParams({
            chatCompletion: makeChatCompletion({ quest: makeStreamQuest() }),
            flattenQuests: [makeQuest({ status: 'running' })],
          })
        )
      );
      expect(setChatCompletion).not.toHaveBeenCalled();
    });

    it('does nothing once the turn is already complete', () => {
      renderHook(() =>
        useStreamingMessageMerge(
          baseParams({
            chatCompletion: makeChatCompletion({ completed: true, quest: makeStreamQuest() }),
            flattenQuests: [makeQuest({ status: 'done' })],
          })
        )
      );
      expect(setChatCompletion).not.toHaveBeenCalled();
    });
  });

  describe('a reply already running when the notebook loads', () => {
    const idle = makeChatCompletion({ completed: true });
    // Its own id: earlier recovery tests mark q1 terminal in the per-tab tracker.
    const running = makeQuest({ id: 'q-reload', status: 'running', replies: ['partial'] });

    it('holds the quest so the composer shows Stop, and refetches to confirm it', () => {
      renderHook(() => useStreamingMessageMerge(baseParams({ chatCompletion: idle, flattenQuests: [running] })));

      const update = setChatCompletion.mock.calls[0][0] as (prev: IChatCompletion) => IChatCompletion;
      const next = update(idle);
      expect(next.completed).toBe(false);
      expect(next.quest).toMatchObject({ id: 'q-reload', sessionId: SESSION_ID, status: 'running' });
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['quests', 'session', SESSION_ID] });
    });

    it('keeps the cached partial reply while the held quest has none of its own', () => {
      const chatCompletion = makeChatCompletion({ quest: makeStreamQuest({ id: 'q-reload', replies: undefined }) });
      const { result } = renderHook(() =>
        useStreamingMessageMerge(baseParams({ chatCompletion, flattenQuests: [running] }))
      );

      expect(result.current.streamingMessageData?.replies).toEqual(['partial']);
    });

    it('releases Stop when the server says the turn is dead', async () => {
      vi.useFakeTimers();
      checkQuestTimeout.mockResolvedValue(makeQuest({ status: 'done' }));
      let state = idle;
      setChatCompletion.mockImplementation((next: IChatCompletion | ((prev: IChatCompletion) => IChatCompletion)) => {
        state = typeof next === 'function' ? next(state) : next;
      });
      const flattenQuests = [makeQuest({ id: 'q-dead', status: 'running' })];
      const { rerender } = renderHook(() =>
        useStreamingMessageMerge(baseParams({ chatCompletion: state, flattenQuests }))
      );
      rerender();
      expect(isChatCompletionActiveFor(state, SESSION_ID)).toBe(true);

      await vi.advanceTimersByTimeAsync(20_000);
      rerender();

      expect(checkQuestTimeout).toHaveBeenCalledWith('q-dead');
      expect(isChatCompletionActiveFor(state, SESSION_ID)).toBe(false);
    });
  });
});
