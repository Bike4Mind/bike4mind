import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QUEST_METRICS, type QuestMetricName } from '@bike4mind/infra';

const mockFindStaleRunning = vi.fn();
const mockSettleIfUnfinished = vi.fn();
const mockConnectDB = vi.fn();
const mockFindUndispatchedCallbacks = vi.fn();
const mockFindStaleDispatchedCallbacks = vi.fn();
const mockDispatchQuestCallback = vi.fn();
const mockRedispatchStaleQuestCallback = vi.fn();
const mockFailExhaustedCallbacks = vi.fn();

vi.mock('@bike4mind/database', () => ({
  connectDB: (...args: unknown[]) => mockConnectDB(...args),
  questRepository: {
    findStaleRunning: (...args: unknown[]) => mockFindStaleRunning(...args),
    settleIfUnfinished: (...args: unknown[]) => mockSettleIfUnfinished(...args),
    findUndispatchedCallbacks: (...args: unknown[]) => mockFindUndispatchedCallbacks(...args),
    findStaleDispatchedCallbacks: (...args: unknown[]) => mockFindStaleDispatchedCallbacks(...args),
    failExhaustedCallbacks: (...args: unknown[]) => mockFailExhaustedCallbacks(...args),
  },
}));

vi.mock('@bike4mind/server-utils/generationCallback/dispatchQuestCallback', () => ({
  dispatchQuestCallback: (...args: unknown[]) => mockDispatchQuestCallback(...args),
  redispatchStaleQuestCallback: (...args: unknown[]) => mockRedispatchStaleQuestCallback(...args),
  GENERATION_CALLBACK_STALE_DISPATCH_MS: 6 * 60 * 60 * 1000,
  GENERATION_CALLBACK_REDISPATCH_HORIZON_MS: 72 * 60 * 60 * 1000,
  GENERATION_CALLBACK_MAX_REDISPATCHES: 3,
}));

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@bike4mind/observability', () => ({
  Logger: vi.fn(function () {
    return mockLogger;
  }),
}));

vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://localhost:27017/%STAGE%' },
}));

vi.mock('sst', () => ({
  Resource: { App: { stage: 'dev' } },
}));

const mockEmitMetric = vi.fn().mockResolvedValue(undefined);
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  emitMetric: (...args: unknown[]) => mockEmitMetric(...args),
}));

vi.mock('@aws-sdk/client-cloudwatch', () => ({
  StandardUnit: { Count: 'Count' },
}));

import { handler, runQuestTimeoutSweep } from './questTimeoutSweep';
import {
  QUEST_TIMEOUT_THRESHOLD_MS,
  STUCK_QUEST_RECOVERED_LOG,
  UNFINISHED_REPLY_NOTICE,
} from '@bike4mind/server-utils/chatCompletion/questTimeoutRecovery';

const staleQuest = (overrides: Record<string, unknown> = {}) => ({
  id: 'q-1',
  status: 'running',
  reply: null,
  replies: [],
  images: [],
  videos: [],
  updatedAt: new Date(Date.now() - 300_000).toISOString(),
  ...overrides,
});

const metricValue = (name: QuestMetricName) => mockEmitMetric.mock.calls.find(call => call[1] === name)?.[2];

describe('questTimeoutSweep cron', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindStaleRunning.mockResolvedValue([]);
    mockSettleIfUnfinished.mockResolvedValue(true);
    mockConnectDB.mockResolvedValue(undefined);
    mockFindUndispatchedCallbacks.mockResolvedValue([]);
    mockFindStaleDispatchedCallbacks.mockResolvedValue([]);
    mockDispatchQuestCallback.mockResolvedValue(undefined);
    mockRedispatchStaleQuestCallback.mockResolvedValue(true);
    mockFailExhaustedCallbacks.mockResolvedValue({ redispatchLimitReached: 0, horizonPassed: 0 });
  });

  it('returns zero recovered when no stuck quests exist', async () => {
    const result = await handler();
    expect(result).toEqual({ status: 'OK', recovered: 0 });
    expect(mockSettleIfUnfinished).not.toHaveBeenCalled();
  });

  it('bounds the candidate query by the liveness threshold, the age floor, and an explicit limit', async () => {
    await handler();

    expect(mockFindStaleRunning).toHaveBeenCalledTimes(1);
    const [opts] = mockFindStaleRunning.mock.calls[0];
    expect(opts.limit).toBe(500);

    // Liveness threshold on the upper bound; a 7-day floor on the lower one, so a steady-state
    // run cannot mass-rewrite the historical backlog of quests abandoned at 'running'.
    const now = Date.now();
    expect(now - opts.olderThan.getTime()).toBeGreaterThanOrEqual(QUEST_TIMEOUT_THRESHOLD_MS);
    expect(now - opts.olderThan.getTime()).toBeLessThan(QUEST_TIMEOUT_THRESHOLD_MS + 60_000);
    expect(now - opts.newerThan.getTime()).toBeGreaterThanOrEqual(7 * 24 * 60 * 60 * 1000);
    expect(now - opts.newerThan.getTime()).toBeLessThan(7 * 24 * 60 * 60 * 1000 + 60_000);
  });

  it('recovers a stuck quest with no content as a timeout error', async () => {
    mockFindStaleRunning.mockResolvedValue([staleQuest()]);

    const result = await handler();

    expect(result).toEqual({ status: 'OK', recovered: 1 });
    expect(mockSettleIfUnfinished).toHaveBeenCalledWith(
      'q-1',
      expect.objectContaining({ status: 'done', type: 'error' })
    );
    expect(mockDispatchQuestCallback).toHaveBeenCalledWith('q-1', expect.anything());
  });

  it('logs a recovered quest at error level so the ERROR log subscription forwards it to Slack', async () => {
    mockFindStaleRunning.mockResolvedValue([staleQuest()]);

    await handler();

    // The Slack error channel is fed only by ERROR-level lines (infra/logMonitor.ts);
    // a warn-level recovery is invisible to LiveOps. The message is the shared
    // recovery constant so the same filter catches every settle site.
    expect(mockLogger.error).toHaveBeenCalledWith(STUCK_QUEST_RECOVERED_LOG, {
      questId: 'q-1',
      via: 'sweep',
    });
    const recoveryLogs = mockLogger.error.mock.calls.filter(([msg]) => msg === STUCK_QUEST_RECOVERED_LOG);
    expect(recoveryLogs).toHaveLength(1);
  });

  it('recovers a stuck quest with content by flipping status only (no error clobber)', async () => {
    mockFindStaleRunning.mockResolvedValue([
      staleQuest({ id: 'q-2', reply: 'partial answer', replies: ['partial answer'] }),
    ]);

    const result = await handler();

    expect(result).toEqual({ status: 'OK', recovered: 1 });
    expect(mockSettleIfUnfinished).toHaveBeenCalledWith('q-2', {
      status: 'done',
      finishReason: 'timeout',
      replies: ['partial answer', `\n\n${UNFINISHED_REPLY_NOTICE}`],
      reply: `partial answer\n\n${UNFINISHED_REPLY_NOTICE}`,
      turnStop: { cause: 'worker_lost', at: expect.any(Date) },
    });
  });

  it.each([
    ['videos', { videos: ['clip.mp4'] }],
    ['structuredReplies', { structuredReplies: [{ role: 'assistant', content: [{ type: 'text', text: 'hi' }] }] }],
    ['toolResults', { toolResults: [{ tool_use_id: 'call_1', content: 'tool output' }] }],
  ])('treats %s as renderable content rather than stamping a timeout error', async (_field, content) => {
    mockFindStaleRunning.mockResolvedValue([staleQuest(content)]);

    await handler();

    // A tool-heavy run can produce a fully renderable answer with reply/replies/images empty;
    // grading that "nothing to show" writes an error next to output the user can see.
    const [, patch] = mockSettleIfUnfinished.mock.calls[0];
    expect(patch).toMatchObject({ status: 'done', finishReason: 'timeout' });
    expect(patch.type).toBeUndefined();
  });

  it('recovers multiple stuck quests in one sweep', async () => {
    mockFindStaleRunning.mockResolvedValue([
      staleQuest({ id: 'q-a' }),
      staleQuest({ id: 'q-b', reply: 'content', replies: ['content'], images: ['img.png'] }),
    ]);

    const result = await handler();

    expect(result).toEqual({ status: 'OK', recovered: 2 });
    expect(mockSettleIfUnfinished).toHaveBeenCalledTimes(2);
  });

  it('continues recovering remaining quests when one write fails', async () => {
    mockFindStaleRunning.mockResolvedValue([staleQuest({ id: 'q-fail' }), staleQuest({ id: 'q-ok' })]);
    mockSettleIfUnfinished.mockRejectedValueOnce(new Error('transient DB error')).mockResolvedValue(true);

    const result = await handler();

    expect(result).toEqual({ status: 'OK', recovered: 1 });
    expect(mockSettleIfUnfinished).toHaveBeenCalledTimes(2);
    // The failed write must not alert: only q-ok was actually recovered, exactly once.
    const recoveryLogs = mockLogger.error.mock.calls.filter(([msg]) => msg === STUCK_QUEST_RECOVERED_LOG);
    expect(recoveryLogs).toHaveLength(1);
    expect(recoveryLogs[0][1]).toEqual({ questId: 'q-ok', via: 'sweep' });
  });

  it('does not count a quest that finished between the read and the write', async () => {
    mockFindStaleRunning.mockResolvedValue([staleQuest({ id: 'q-raced' }), staleQuest({ id: 'q-stuck' })]);
    // The compare-and-set found nothing to patch: the run committed its real answer in the gap.
    mockSettleIfUnfinished.mockResolvedValueOnce(false).mockResolvedValue(true);

    const result = await handler();

    expect(result).toEqual({ status: 'OK', recovered: 1 });
    expect(metricValue(QUEST_METRICS.TimeoutSweepRecovered)).toBe(1);
    // The lost race must not alert: the settle site that actually won logs for itself. Only the
    // recovered quest is reported, exactly once.
    const recoveryLogs = mockLogger.error.mock.calls.filter(([msg]) => msg === STUCK_QUEST_RECOVERED_LOG);
    expect(recoveryLogs).toHaveLength(1);
    expect(recoveryLogs[0][1]).toEqual({ questId: 'q-stuck', via: 'sweep' });
  });

  it('reports candidate depth separately from recovered count', async () => {
    mockFindStaleRunning.mockResolvedValue([staleQuest({ id: 'q-a' }), staleQuest({ id: 'q-b' })]);
    mockSettleIfUnfinished.mockResolvedValueOnce(false).mockResolvedValue(true);

    await handler();

    // Two distinct numbers: `recovered` alone cannot tell a drained backlog from a capped run.
    expect(metricValue(QUEST_METRICS.TimeoutSweepCandidates)).toBe(2);
    expect(metricValue(QUEST_METRICS.TimeoutSweepRecovered)).toBe(1);
  });

  it('emits the run metric even when the candidate query throws', async () => {
    mockFindStaleRunning.mockRejectedValue(new Error('cannot reach primary'));

    await expect(handler()).rejects.toThrow('cannot reach primary');

    // Ordered ahead of the query so a totally broken sweep is distinguishable from one that
    // was never scheduled.
    expect(metricValue(QUEST_METRICS.TimeoutSweepRuns)).toBe(1);
  });

  it('emits the run metric even when the database connection fails', async () => {
    mockConnectDB.mockRejectedValue(new Error('connection refused'));

    await expect(handler()).rejects.toThrow('connection refused');

    expect(metricValue(QUEST_METRICS.TimeoutSweepRuns)).toBe(1);
    expect(mockFindStaleRunning).not.toHaveBeenCalled();
  });

  it('settles stuck quests without emitting any metric when metrics are off (self-host)', async () => {
    mockFindStaleRunning.mockResolvedValue([staleQuest()]);

    const result = await runQuestTimeoutSweep({ emitMetrics: false });

    expect(result).toEqual({ status: 'OK', recovered: 1 });
    expect(mockSettleIfUnfinished).toHaveBeenCalledWith('q-1', expect.objectContaining({ status: 'done' }));
    expect(mockConnectDB).not.toHaveBeenCalled();
    expect(mockEmitMetric).not.toHaveBeenCalled();
  });

  it('runs the callback backstop even when no quest is stuck, redispatching each id', async () => {
    // The steady-state tick: nothing to recover. The backstop must still run, since a missed
    // callback is independent of timeout recovery.
    mockFindStaleRunning.mockResolvedValue([]);
    mockFindUndispatchedCallbacks.mockResolvedValue(['q-x', 'q-y']);

    await handler();

    expect(mockFindUndispatchedCallbacks).toHaveBeenCalledTimes(1);
    const [opts] = mockFindUndispatchedCallbacks.mock.calls[0];
    expect(opts.limit).toBe(100);

    const now = Date.now();
    const graceMs = 2 * 60 * 1000;
    expect(now - opts.settledBefore.getTime()).toBeGreaterThanOrEqual(graceMs);
    expect(now - opts.settledBefore.getTime()).toBeLessThan(graceMs + 60_000);

    expect(mockDispatchQuestCallback).toHaveBeenCalledTimes(2);
    expect(mockDispatchQuestCallback).toHaveBeenCalledWith('q-x', expect.anything());
    expect(mockDispatchQuestCallback).toHaveBeenCalledWith('q-y', expect.anything());
    expect(metricValue(QUEST_METRICS.TimeoutSweepCallbacksRedispatched)).toBe(2);
  });

  it('does not fail the sweep when the callback backstop read fails', async () => {
    mockFindStaleRunning.mockResolvedValue([staleQuest({ id: 'q-not-applied' })]);
    mockSettleIfUnfinished.mockResolvedValue(false);
    mockFindUndispatchedCallbacks.mockRejectedValue(new Error('cannot reach primary'));

    const result = await handler();

    expect(result).toEqual({ status: 'OK', recovered: 0 });
    expect(mockFindUndispatchedCallbacks).toHaveBeenCalledTimes(1);
    expect(mockDispatchQuestCallback).not.toHaveBeenCalled();
  });

  it('re-enqueues callbacks stuck at dispatched past the window, with one criteria for read and reclaim', async () => {
    mockFindStaleDispatchedCallbacks.mockResolvedValue(['q-stuck']);
    mockFindUndispatchedCallbacks.mockResolvedValue(['q-missed']);

    await handler();

    expect(mockFindStaleDispatchedCallbacks).toHaveBeenCalledTimes(1);
    const [opts] = mockFindStaleDispatchedCallbacks.mock.calls[0];
    expect(opts.limit).toBe(100);
    expect(opts.maxRedispatches).toBe(3);
    const windowMs = 6 * 60 * 60 * 1000;
    expect(Date.now() - opts.dispatchedBefore.getTime()).toBeGreaterThanOrEqual(windowMs);
    expect(Date.now() - opts.dispatchedBefore.getTime()).toBeLessThan(windowMs + 60_000);
    const horizonMs = 72 * 60 * 60 * 1000;
    expect(Date.now() - opts.dispatchedAfter.getTime()).toBeGreaterThanOrEqual(horizonMs);
    expect(Date.now() - opts.dispatchedAfter.getTime()).toBeLessThan(horizonMs + 60_000);

    expect(mockRedispatchStaleQuestCallback).toHaveBeenCalledWith(
      'q-stuck',
      { dispatchedBefore: opts.dispatchedBefore, dispatchedAfter: opts.dispatchedAfter, maxRedispatches: 3 },
      expect.anything()
    );
    expect(mockDispatchQuestCallback).toHaveBeenCalledWith('q-missed', expect.anything());
    expect(metricValue(QUEST_METRICS.TimeoutSweepCallbacksRedispatched)).toBe(1);
    expect(metricValue(QUEST_METRICS.TimeoutSweepStaleCallbacksReenqueued)).toBe(1);
  });

  it('counts only the stale re-sends that actually went out', async () => {
    mockFindStaleDispatchedCallbacks.mockResolvedValue(['q-sent', 'q-lost-race']);
    mockRedispatchStaleQuestCallback.mockImplementation(async (questId: string) => questId === 'q-sent');

    await handler();

    expect(mockRedispatchStaleQuestCallback).toHaveBeenCalledTimes(2);
    expect(metricValue(QUEST_METRICS.TimeoutSweepStaleCallbacksReenqueued)).toBe(1);
  });

  it('still runs the stale-dispatch backstop when the pending backstop read fails', async () => {
    mockFindUndispatchedCallbacks.mockRejectedValue(new Error('cannot reach primary'));
    mockFindStaleDispatchedCallbacks.mockResolvedValue(['q-stuck']);

    const result = await handler();

    expect(result).toEqual({ status: 'OK', recovered: 0 });
    expect(mockRedispatchStaleQuestCallback).toHaveBeenCalledWith('q-stuck', expect.anything(), expect.anything());
    expect(mockDispatchQuestCallback).not.toHaveBeenCalled();
  });

  it('still runs the pending backstop when the stale-dispatch read fails', async () => {
    mockFindStaleDispatchedCallbacks.mockRejectedValue(new Error('cannot reach primary'));
    mockFindUndispatchedCallbacks.mockResolvedValue(['q-missed']);

    const result = await handler();

    expect(result).toEqual({ status: 'OK', recovered: 0 });
    expect(mockDispatchQuestCallback).toHaveBeenCalledWith('q-missed', expect.anything());
    expect(mockRedispatchStaleQuestCallback).not.toHaveBeenCalled();
  });

  it('fails exhausted callbacks after the stale re-send, with the same window and horizon', async () => {
    mockFindStaleDispatchedCallbacks.mockResolvedValue(['q-stuck']);
    mockFailExhaustedCallbacks.mockResolvedValue({ redispatchLimitReached: 2, horizonPassed: 1 });

    await handler();

    expect(mockFailExhaustedCallbacks).toHaveBeenCalledTimes(1);
    // Ordered after the re-send so a callback reclaimed this tick carries a fresh dispatchedAt.
    expect(mockRedispatchStaleQuestCallback.mock.invocationCallOrder[0]).toBeLessThan(
      mockFailExhaustedCallbacks.mock.invocationCallOrder[0]
    );
    const [opts] = mockFailExhaustedCallbacks.mock.calls[0];
    const [staleOpts] = mockFindStaleDispatchedCallbacks.mock.calls[0];
    expect(opts).toEqual({
      staleBefore: staleOpts.dispatchedBefore,
      horizonBefore: staleOpts.dispatchedAfter,
      maxRedispatches: 3,
    });
    expect(metricValue(QUEST_METRICS.TimeoutSweepCallbacksFailedLimitReached)).toBe(2);
    expect(metricValue(QUEST_METRICS.TimeoutSweepCallbacksFailedHorizonPassed)).toBe(1);
  });

  it('does not fail the sweep when failing exhausted callbacks throws', async () => {
    mockFindStaleRunning.mockResolvedValue([staleQuest()]);
    mockFailExhaustedCallbacks.mockRejectedValue(new Error('cannot reach primary'));

    const result = await handler();

    expect(result).toEqual({ status: 'OK', recovered: 1 });
    expect(mockLogger.error).toHaveBeenCalledWith('[QuestTimeoutSweep] Exhausted callback failure sweep failed', {
      err: expect.any(Error),
    });
    expect(metricValue(QUEST_METRICS.TimeoutSweepCallbacksFailedLimitReached)).toBe(0);
    expect(metricValue(QUEST_METRICS.TimeoutSweepCallbacksFailedHorizonPassed)).toBe(0);
  });
});
