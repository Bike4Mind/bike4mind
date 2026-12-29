import { describe, it, expect, beforeEach, vi } from 'vitest';

interface FakeQuest {
  id: string;
  agentExecutionId: string;
  status: string;
}

const { fakeQuests, updates, staleIds, metrics, failQuestIds, settlementMarkers } = vi.hoisted(() => ({
  fakeQuests: [] as FakeQuest[],
  updates: [] as Array<Record<string, unknown>>,
  staleIds: [] as string[],
  metrics: [] as Array<{ name: string; value: number }>,
  failQuestIds: new Set<string>(),
  settlementMarkers: new Map<string, Date>(),
}));

const TERMINAL = ['done', 'stopped'];

vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(),
  agentExecutionRepository: {
    findStaleActiveIds: vi.fn(async () => staleIds),
    markAbandoned: vi.fn(async (ids: string[]) =>
      ids.map(id => ({ id, userId: 'u1', linkedQuestId: `q-${id}`, lastUpdatedAt: new Date('2026-12-12T04:15:00Z') }))
    ),
    markQuestSettlementFailed: vi.fn(async (ids: string[]) => {
      for (const id of ids) settlementMarkers.set(id, new Date());
    }),
    clearQuestSettlementFailed: vi.fn(async (ids: string[]) => {
      for (const id of ids) settlementMarkers.delete(id);
    }),
    findFailedQuestSettlementIds: vi.fn(async ({ limit, olderThan }: { limit: number; olderThan: Date }) =>
      [...settlementMarkers.entries()]
        .filter(([, failedAt]) => failedAt.getTime() < olderThan.getTime())
        .sort((a, b) => a[1].getTime() - b[1].getTime())
        .slice(0, limit)
        .map(([id, failedAt]) => ({ id, failedAt }))
    ),
  },
  questRepository: {
    findUnfinishedByAgentExecutionIds: vi.fn(async (ids: string[]) =>
      fakeQuests
        .filter(q => ids.includes(q.agentExecutionId) && !TERMINAL.includes(q.status))
        .map(({ status: _s, ...content }) => content)
    ),
    settleIfUnfinished: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      if (failQuestIds.has(id)) throw new Error('settle write failed');
      updates.push({ id, ...patch });
      return true;
    }),
  },
}));

vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://test/%STAGE%' } }));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  emitMetric: vi.fn(async (_ns: string, name: string, value: number) => {
    metrics.push({ name, value });
  }),
}));
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@bike4mind/observability', () => ({
  Logger: vi.fn(function () {
    return mockLogger;
  }),
}));

import { handler, runAbandonedExecutionSweep } from './agentExecutionAbandonedSweep';
import { ABANDONED_REPLY } from '@bike4mind/server-utils/chatCompletion/questTimeoutRecovery';

describe('agentExecutionAbandonedSweep - handler', () => {
  beforeEach(() => {
    fakeQuests.length = 0;
    updates.length = 0;
    staleIds.length = 0;
    metrics.length = 0;
    failQuestIds.clear();
    settlementMarkers.clear();
    vi.clearAllMocks();
  });

  it('runs the same recovery without CloudWatch metrics for self-host', async () => {
    staleIds.push('exec1');
    fakeQuests.push({ id: 'q1', agentExecutionId: 'exec1', status: 'pending' });
    const result = await runAbandonedExecutionSweep({ emitMetrics: false });
    expect(result).toMatchObject({ marked: 1, questsSettled: 1 });
    expect(metrics).toEqual([]);
  });

  it('settles the quests of the executions it sweeps', async () => {
    // Guards the wiring, not the helper: before this, markAbandoned ran and the
    // bubble was left spinning because nothing propagated to the quest.
    staleIds.push('exec1');
    fakeQuests.push({ id: 'q1', agentExecutionId: 'exec1', status: 'pending' });

    const result = await handler();

    expect(result).toMatchObject({ status: 'OK', marked: 1, questsSettled: 1 });
    expect(updates).toEqual([
      {
        id: 'q1',
        status: 'done',
        type: 'error',
        reply: ABANDONED_REPLY,
        fallbackInfo: null,
        turnStop: { cause: 'worker_lost', at: expect.any(Date) },
      },
    ]);
  });

  it('logs a non-empty sweep at error level so the ERROR subscription forwards it to Slack', async () => {
    staleIds.push('exec1');
    fakeQuests.push({ id: 'q1', agentExecutionId: 'exec1', status: 'pending' });

    await handler();

    // warn never reaches the LiveOps Slack channel; only ERROR lines do.
    expect(mockLogger.error).toHaveBeenCalledWith(
      '[AgentExecutionAbandonedSweep] Marked abandoned',
      expect.objectContaining({ candidates: 1, marked: 1 })
    );
  });

  it('names the marked executions in the alert fields without a user id, keeping the message constant', async () => {
    staleIds.push('exec1');
    fakeQuests.push({ id: 'q1', agentExecutionId: 'exec1', status: 'pending' });

    await handler();

    const [message, fields] = mockLogger.error.mock.calls[0];
    expect(message).toBe('[AgentExecutionAbandonedSweep] Marked abandoned');
    expect(fields.executions).toEqual([
      { executionId: 'exec1', questId: 'q-exec1', lastUpdatedAt: '2026-12-12T04:15:00.000Z' },
    ]);
    expect(fields.executionsOmitted).toBe(0);
    expect(JSON.stringify(fields)).not.toContain('u1');
  });

  it('caps the itemised executions at 20 and reports how many were left out', async () => {
    for (let i = 0; i < 25; i++) staleIds.push(`exec${i}`);

    await handler();

    const [, fields] = mockLogger.error.mock.calls[0];
    expect(fields.marked).toBe(25);
    expect(fields.executions).toHaveLength(20);
    expect(fields.executionsOmitted).toBe(5);
  });

  it('does not log at error level when every candidate settled before marking', async () => {
    const { agentExecutionRepository } = await import('@bike4mind/database');
    vi.mocked(agentExecutionRepository.markAbandoned).mockResolvedValueOnce([]);
    staleIds.push('exec1');

    await handler();

    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      '[AgentExecutionAbandonedSweep] Candidates settled before marking',
      expect.objectContaining({ candidates: 1, marked: 0 })
    );
  });

  it('emits both the settled count and the failure signal', async () => {
    staleIds.push('exec1');
    fakeQuests.push({ id: 'q1', agentExecutionId: 'exec1', status: 'pending' });

    await handler();

    // A crashed pass and a clean no-op both settle 0, so the failure metric is
    // the only thing that distinguishes them on a dashboard.
    expect(metrics).toContainEqual({ name: 'StrandedQuestsSettled', value: 1 });
    expect(metrics).toContainEqual({ name: 'StrandedQuestSettleFailures', value: 0 });
  });

  it('reports zero settled when the sweep found nothing', async () => {
    const result = await handler();

    expect(result).toMatchObject({ status: 'OK', marked: 0, questsSettled: 0 });
    expect(updates).toEqual([]);
    // A quiet hour still emits both settle metrics: a gap in the data is how a
    // broken cron looks, so it must not also be how a clean run looks.
    expect(metrics).toContainEqual({ name: 'StrandedQuestsSettled', value: 0 });
    expect(metrics).toContainEqual({ name: 'StrandedQuestSettleFailures', value: 0 });
  });

  describe('quest settlement retry', () => {
    it('persists a retry marker when settling a just-abandoned quest fails', async () => {
      // markAbandoned already made exec1 terminal, so a failed settle here has
      // no other path back except the marker this test checks for.
      staleIds.push('exec1');
      fakeQuests.push({ id: 'q1', agentExecutionId: 'exec1', status: 'pending' });
      failQuestIds.add('q1');

      const result = await runAbandonedExecutionSweep({ emitMetrics: true });

      expect(result.questsSettled).toBe(0);
      expect(settlementMarkers.has('exec1')).toBe(true);
      expect(metrics).toContainEqual({ name: 'StrandedQuestSettleFailures', value: 1 });
    });

    it('retries a marked execution on the next tick and clears the marker once it settles', async () => {
      // Fake time, not just wall-clock ordering: the retry pass excludes markers
      // written by its own tick, so two calls back to back with no clock
      // movement between them would leave tick one's marker ineligible on
      // tick two too, and this test would pass for the wrong reason.
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        staleIds.push('exec1');
        fakeQuests.push({ id: 'q1', agentExecutionId: 'exec1', status: 'pending' });
        failQuestIds.add('q1');

        const first = await runAbandonedExecutionSweep({ emitMetrics: false });
        expect(first.questsSettled).toBe(0);
        expect(settlementMarkers.has('exec1')).toBe(true);
        expect(updates).toEqual([]);

        // Tick two: nothing newly stale, but the transient failure has cleared.
        vi.advanceTimersByTime(60 * 60_000);
        staleIds.length = 0;
        failQuestIds.delete('q1');

        const second = await runAbandonedExecutionSweep({ emitMetrics: false });

        expect(second.questsSettled).toBe(1);
        expect(settlementMarkers.has('exec1')).toBe(false);
        expect(updates).toEqual([
          {
            id: 'q1',
            status: 'done',
            type: 'error',
            reply: ABANDONED_REPLY,
            fallbackInfo: null,
            turnStop: { cause: 'worker_lost', at: expect.any(Date) },
          },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports a still-failing retry candidate past 24h as stuck without dropping it', async () => {
      settlementMarkers.set('exec-old', new Date(Date.now() - 25 * 60 * 60 * 1000));
      fakeQuests.push({ id: 'q-old', agentExecutionId: 'exec-old', status: 'pending' });
      failQuestIds.add('q-old');

      const result = await runAbandonedExecutionSweep({ emitMetrics: true });

      expect(result.questsSettled).toBe(0);
      expect(settlementMarkers.has('exec-old')).toBe(true);
      expect(metrics).toContainEqual({ name: 'QuestSettlementRetryStuck', value: 1 });
      expect(metrics).toContainEqual({ name: 'QuestSettlementRetryBacklog', value: 1 });
    });
  });
});
