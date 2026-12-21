import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  findStaleVoiceHolds,
  claimVoiceHold,
  incrementCredits,
  createTransaction,
  connectDB,
  emitMetrics,
  countOpenVoiceHolds,
  readVoicePlanMinuteStatus,
  readProviderConversation,
} = vi.hoisted(() => ({
  countOpenVoiceHolds: vi.fn(async () => 3),
  readVoicePlanMinuteStatus: vi.fn(),
  readProviderConversation: vi.fn(),
  findStaleVoiceHolds: vi.fn(),
  claimVoiceHold: vi.fn(),
  incrementCredits: vi.fn(),
  createTransaction: vi.fn(),
  connectDB: vi.fn(async () => undefined),
  emitMetrics: vi.fn(async () => undefined),
}));

vi.mock('@bike4mind/database', () => ({
  connectDB,
  sessionRepository: { findStaleVoiceHolds, claimVoiceHold, countOpenVoiceHolds },
}));
// The settle path imports these from their own modules.
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<object>()),
  withTransaction: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));
vi.mock('@bike4mind/database/models/billing/exchangeAttribution', () => ({
  warmExchangeAttribution: async () => undefined,
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { findStaleVoiceHolds, claimVoiceHold, countOpenVoiceHolds },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { incrementCredits } }));
vi.mock('@bike4mind/database/models/billing/CreditTransactionModel', () => ({
  creditTransactionRepository: { createTransaction },
}));
vi.mock('@bike4mind/database/models/billing/UsageEventModel', () => ({ usageEventRepository: { record: vi.fn() } }));
// Written inside the settlement transaction, so an unmocked write would fail the settle.
vi.mock('@bike4mind/database/models/billing/VoiceCallModel', () => ({
  voiceCallRepository: { recordEnded: vi.fn(async () => undefined) },
}));
vi.mock('@bike4mind/database/models/billing/newAccountSpendCapAdapters', () => ({ newAccountSpendCapAdapters: {} }));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    info() {}
    warn() {}
    error() {}
  },
}));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({ emitMetrics }));
vi.mock('@bike4mind/server-utils/voice/voicePlanUsage', () => ({
  readVoicePlanMinuteStatus,
  emitVoiceConnectedSeconds: vi.fn(async () => undefined),
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://host/%STAGE%' } }));
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));
vi.mock('@bike4mind/server-utils/voice/providerConversation', async importOriginal => ({
  ...(await importOriginal<object>()),
  readProviderConversation,
}));

import { voicePlanMinuteStatus } from '@bike4mind/common';
import {
  handler,
  publishVoicePlanMetrics,
  REALTIME_VOICE_HOLD_STALE_AFTER_MS,
  runVoiceHoldSweep,
  VOICE_HOLD_STALE_AFTER_MS,
  VOICE_HOLD_SWEEP_LIMIT,
  VOICE_HOLD_SWEEP_LOOKUP_BUDGET_MS,
} from './voiceHoldSweep';
import { PROVIDER_CONVERSATION_TIMEOUT_MS } from '@bike4mind/server-utils/voice/providerConversation';
import { PROVIDER_LOOKUP_MIN_MS } from '@bike4mind/server-utils/voice/settleVoiceHold';
import {
  creditsForElapsed,
  MAX_SESSION_SECONDS,
  REALTIME_VOICE_HOLD_SECONDS,
} from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { VOICE_CALL_SLOT_SECONDS } from '@bike4mind/server-utils/voice/voiceCallCapacity';

const NOW = new Date('2026-10-11T12:00:00Z');
const STARTED = new Date(NOW.getTime() - 60 * 60 * 1000);
const RESERVED = 1000;
const at = (seconds: number) => new Date(STARTED.getTime() + seconds * 1000);
const hold = (
  id: string,
  voiceConnectedAt: Date | null = null,
  voiceLastActivityAt: Date | null = null,
  realtime = false
) => ({
  id,
  userId: `user-${id}`,
  voiceReservedCredits: RESERVED,
  voiceSessionStartedAt: STARTED,
  voiceConnectedAt,
  voiceLastActivityAt,
  realtime,
});

describe('voiceHoldSweep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findStaleVoiceHolds.mockResolvedValue([]);
    claimVoiceHold.mockResolvedValue({ billedCredits: null });
    createTransaction.mockImplementation(async (_type: string, row: object) => ({ id: 'tx', ...row }));
  });

  it('only asks for holds older than the longest call plus the safety margin, bounded per run', async () => {
    await runVoiceHoldSweep(NOW);

    const [startedBefore, realtimeStartedBefore, limit] = findStaleVoiceHolds.mock.calls[0];
    expect(NOW.getTime() - startedBefore.getTime()).toBe(VOICE_HOLD_STALE_AFTER_MS);
    expect(VOICE_HOLD_STALE_AFTER_MS).toBeGreaterThan(MAX_SESSION_SECONDS * 1000);
    expect(NOW.getTime() - realtimeStartedBefore.getTime()).toBe(REALTIME_VOICE_HOLD_STALE_AFTER_MS);
    expect(REALTIME_VOICE_HOLD_STALE_AFTER_MS).toBeGreaterThan(REALTIME_VOICE_HOLD_SECONDS * 1000);
    expect(limit).toBe(VOICE_HOLD_SWEEP_LIMIT);
  });

  it('charges a silent connected call closed via its tab for its connected time', async () => {
    // Connected 10 s after the hold opened; heartbeats stopped 150 s later when the tab closed.
    findStaleVoiceHolds.mockResolvedValue([hold('a', at(10), at(160))]);

    await runVoiceHoldSweep(NOW);

    const charged = creditsForElapsed(RESERVED, 150);
    expect(charged).toBeGreaterThan(0);
    expect(incrementCredits).toHaveBeenCalledWith('user-a', RESERVED - charged);
  });

  it('refunds the whole hold of a call that never connected', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a')]);

    const result = await runVoiceHoldSweep(NOW);

    expect(claimVoiceHold).toHaveBeenCalledWith('a', STARTED);
    expect(incrementCredits).toHaveBeenCalledWith('user-a', RESERVED);
    expect(result).toEqual({ candidates: 1, settled: 1, refundedCredits: RESERVED, alreadySettled: 0, failed: 0 });
  });

  it('charges the whole hold for a call that ran past the cap', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a', at(5), at(5 + MAX_SESSION_SECONDS * 2))]);

    const result = await runVoiceHoldSweep(NOW);

    expect(incrementCredits).not.toHaveBeenCalled();
    expect(result).toMatchObject({ settled: 1, refundedCredits: 0 });
  });

  it('bills nothing past the connect when a connected call never reported again', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a', at(10))]);

    await runVoiceHoldSweep(NOW);

    expect(incrementCredits).toHaveBeenCalledWith('user-a', RESERVED);
  });

  it('moves no credits for a hold another settler claimed first', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a')]);
    claimVoiceHold.mockResolvedValue(null);

    const result = await runVoiceHoldSweep(NOW);

    expect(incrementCredits).not.toHaveBeenCalled();
    expect(result).toMatchObject({ settled: 0, alreadySettled: 1 });
  });

  it('keeps sweeping after one hold fails', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a'), hold('b')]);
    claimVoiceHold.mockRejectedValueOnce(new Error('db blip'));

    const result = await runVoiceHoldSweep(NOW);

    expect(incrementCredits).toHaveBeenCalledTimes(1);
    expect(incrementCredits).toHaveBeenCalledWith('user-b', RESERVED);
    expect(result).toMatchObject({ settled: 1, failed: 1 });
  });

  // A realtime client drives its own activity markers, so a silent one (or one that stops sending
  // them) must not be refunded down to its last frame: the floor runs to the sweep.
  it('charges a silent realtime hold its open-time floor up to the sweep, not its last client frame', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a', null, null, true)]);
    claimVoiceHold.mockResolvedValue({ billedCredits: 0 });
    const sweptAt = new Date(STARTED.getTime() + REALTIME_VOICE_HOLD_STALE_AFTER_MS + 60_000);

    await runVoiceHoldSweep(sweptAt);

    expect(incrementCredits).not.toHaveBeenCalled();
    expect(createTransaction).toHaveBeenCalledWith(
      'realtime_voice_usage',
      expect.objectContaining({ ownerId: 'user-a', credits: -RESERVED })
    );
  });

  it('charges a realtime hold whose client stopped reporting early the same as a silent one', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a', at(3), at(60), true)]);
    claimVoiceHold.mockResolvedValue({ billedCredits: 300 });
    const sweptAt = new Date(STARTED.getTime() + REALTIME_VOICE_HOLD_STALE_AFTER_MS + 60_000);

    await runVoiceHoldSweep(sweptAt);

    expect(incrementCredits).not.toHaveBeenCalled();
    expect(createTransaction).toHaveBeenCalledWith(
      'realtime_voice_usage',
      expect.objectContaining({ credits: -(RESERVED - 300) })
    );
  });

  it('counts a hold whose refund failed as failed, for the next run to retry', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a')]);
    incrementCredits.mockRejectedValueOnce(new Error('db blip'));

    const result = await runVoiceHoldSweep(NOW);

    expect(result).toMatchObject({ settled: 0, refundedCredits: 0, failed: 1 });
  });

  it('connects to the stage database before sweeping', async () => {
    await handler();
    expect(connectDB).toHaveBeenCalledWith('mongodb://host/test');
    expect(findStaleVoiceHolds).toHaveBeenCalledTimes(1);
  });

  // The alarms in infra/alarms.ts match on this namespace, these names and exactly { Stage }.
  it('publishes the settled and failed counts for the stage alarms', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a'), hold('b')]);
    incrementCredits.mockRejectedValueOnce(new Error('db blip'));

    await handler();

    expect(emitMetrics).toHaveBeenNthCalledWith(1, 'Lumina5/Voice', [
      { name: 'HoldSweepSettled', value: 1, dimensions: { Stage: 'test' }, unit: 'Count' },
      { name: 'HoldSweepFailed', value: 1, dimensions: { Stage: 'test' }, unit: 'Count' },
    ]);
  });

  it('reports a run that fails before reaching the holds as a failure, and still throws', async () => {
    findStaleVoiceHolds.mockRejectedValueOnce(new Error('query failed'));

    await expect(handler()).rejects.toThrow('query failed');

    expect(emitMetrics).toHaveBeenCalledWith('Lumina5/Voice', [
      { name: 'HoldSweepSettled', value: 0, dimensions: { Stage: 'test' }, unit: 'Count' },
      { name: 'HoldSweepFailed', value: 1, dimensions: { Stage: 'test' }, unit: 'Count' },
    ]);
  });

  it('reports a run that cannot reach the database as a failure, and still throws', async () => {
    connectDB.mockRejectedValueOnce(new Error('database unreachable'));

    await expect(handler()).rejects.toThrow('database unreachable');

    expect(findStaleVoiceHolds).not.toHaveBeenCalled();
    expect(emitMetrics).toHaveBeenCalledWith('Lumina5/Voice', [
      { name: 'HoldSweepSettled', value: 0, dimensions: { Stage: 'test' }, unit: 'Count' },
      { name: 'HoldSweepFailed', value: 1, dimensions: { Stage: 'test' }, unit: 'Count' },
    ]);
  });

  it('leaves metrics to the hosted handler, so the self-host twin never calls CloudWatch', async () => {
    findStaleVoiceHolds.mockResolvedValue([hold('a')]);

    await runVoiceHoldSweep(NOW);

    expect(emitMetrics).not.toHaveBeenCalled();
  });

  describe("provider's conversation record", () => {
    const withConversation = (id: string, connectedAt: Date | null, lastActivityAt: Date | null) => ({
      ...hold(id, connectedAt, lastActivityAt),
      voiceProviderConversationId: `conv-${id}`,
    });

    it('settles a backlog of slow provider reads within the run budget, falling back past it', async () => {
      const backlog = Array.from({ length: 40 }, (_, i) => withConversation(`h${i}`, at(10), at(160)));
      findStaleVoiceHolds.mockResolvedValue(backlog);
      // Every read runs out its full timeout, on a clock the test advances.
      let clock = NOW.getTime();
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const timeouts: number[] = [];
      readProviderConversation.mockImplementation(async (_id: string, options: { timeoutMs: number }) => {
        timeouts.push(options.timeoutMs);
        clock += options.timeoutMs;
        return { kind: 'unavailable', reason: 'TimeoutError' };
      });

      try {
        const result = await runVoiceHoldSweep(NOW);

        expect(result).toMatchObject({ candidates: 40, settled: 40, failed: 0 });
        const budgetedReads =
          Math.floor((VOICE_HOLD_SWEEP_LOOKUP_BUDGET_MS - PROVIDER_LOOKUP_MIN_MS) / PROVIDER_CONVERSATION_TIMEOUT_MS) +
          1;
        expect(readProviderConversation).toHaveBeenCalledTimes(budgetedReads);
        expect(clock - NOW.getTime()).toBeLessThanOrEqual(VOICE_HOLD_SWEEP_LOOKUP_BUDGET_MS);
        expect(Math.max(...timeouts)).toBeLessThanOrEqual(PROVIDER_CONVERSATION_TIMEOUT_MS);
        // Every hold, read or not, still bills its connected time from the connect beats.
        expect(incrementCredits).toHaveBeenCalledTimes(40);
        expect(incrementCredits).toHaveBeenLastCalledWith('user-h39', RESERVED - creditsForElapsed(RESERVED, 150));
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
    });

    it('bills a record still in progress at the sweep from the connect beats, not the whole hold', async () => {
      findStaleVoiceHolds.mockResolvedValue([withConversation('a', at(10), at(160))]);
      claimVoiceHold.mockResolvedValue({ billedCredits: null, providerConversationId: 'conv-a' });
      readProviderConversation.mockResolvedValue({
        kind: 'found',
        conversation: { status: 'in-progress', startedAt: at(10), durationSeconds: 0 },
      });

      await runVoiceHoldSweep(NOW);

      expect(readProviderConversation).toHaveBeenCalledWith('conv-a', expect.anything());
      expect(incrementCredits).toHaveBeenCalledWith('user-a', RESERVED - creditsForElapsed(RESERVED, 150));
    });

    it("bills a finished record's duration at the sweep", async () => {
      findStaleVoiceHolds.mockResolvedValue([withConversation('a', null, null)]);
      claimVoiceHold.mockResolvedValue({ billedCredits: null, providerConversationId: 'conv-a' });
      readProviderConversation.mockResolvedValue({
        kind: 'found',
        conversation: { status: 'done', startedAt: at(10), durationSeconds: 180 },
      });

      await runVoiceHoldSweep(NOW);

      expect(incrementCredits).toHaveBeenCalledWith('user-a', RESERVED - creditsForElapsed(RESERVED, 180));
    });
  });

  it('publishes the plan minute metrics after the sweep', async () => {
    readVoicePlanMinuteStatus.mockResolvedValue(
      voicePlanMinuteStatus({ usedMinutes: 150, planMinutes: 200, warnPercent: 70, pausePercent: 90 })
    );

    await handler();

    expect(emitMetrics).toHaveBeenCalledTimes(2);
    expect(emitMetrics).toHaveBeenLastCalledWith('Lumina5/Voice', [
      { name: 'ActiveCalls', value: 3, dimensions: { Stage: 'test' }, unit: 'Count' },
      { name: 'PlanMinutesOverWarn', value: 1, dimensions: { Stage: 'test' }, unit: 'Count' },
      { name: 'FreeVoicePaused', value: 0, dimensions: { Stage: 'test' }, unit: 'Count' },
      { name: 'PlanMinutesUsedPercent', value: 75, dimensions: { Stage: 'test' }, unit: 'Percent' },
    ]);
  });
});

describe('publishVoicePlanMetrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('raises the pause flag and leaves the percent out while the plan minutes are unset', async () => {
    readVoicePlanMinuteStatus.mockResolvedValueOnce(
      voicePlanMinuteStatus({ usedMinutes: 190, planMinutes: 200, warnPercent: 70, pausePercent: 90 })
    );
    await publishVoicePlanMetrics('production', NOW);
    expect(emitMetrics).toHaveBeenLastCalledWith(
      'Lumina5/Voice',
      expect.arrayContaining([expect.objectContaining({ name: 'FreeVoicePaused', value: 1 })])
    );

    readVoicePlanMinuteStatus.mockResolvedValueOnce(
      voicePlanMinuteStatus({ usedMinutes: 190, planMinutes: 0, warnPercent: 70, pausePercent: 90 })
    );
    await publishVoicePlanMetrics('production', NOW);
    const [, metrics] = emitMetrics.mock.lastCall as unknown as [string, { name: string; value: number }[]];
    expect(metrics.map(m => m.name)).not.toContain('PlanMinutesUsedPercent');
    expect(metrics).toContainEqual(expect.objectContaining({ name: 'FreeVoicePaused', value: 0 }));
  });

  it('counts the holds opened within the longest a call can run', async () => {
    readVoicePlanMinuteStatus.mockResolvedValueOnce(
      voicePlanMinuteStatus({ usedMinutes: 0, planMinutes: 200, warnPercent: 70, pausePercent: 90 })
    );
    await publishVoicePlanMetrics('production', NOW);
    const [since] = countOpenVoiceHolds.mock.lastCall as unknown as [Date];
    expect(since.getTime()).toBe(NOW.getTime() - VOICE_CALL_SLOT_SECONDS * 1000);
  });

  it('never throws when the usage read fails', async () => {
    readVoicePlanMinuteStatus.mockRejectedValueOnce(new Error('aggregate failed'));
    await expect(publishVoicePlanMetrics('production', NOW)).resolves.toBeUndefined();
    expect(emitMetrics).not.toHaveBeenCalled();
  });
});
