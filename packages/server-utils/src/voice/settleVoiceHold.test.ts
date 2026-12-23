import { CreditHolderType } from '@bike4mind/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  findActiveForSubject,
  claimVoiceHold,
  openVoiceHold,
  incrementCredits,
  createTransaction,
  recordUsageEvent,
  recordVoiceCall,
  logInfo,
  logError,
} = vi.hoisted(() => ({
  findActiveForSubject: vi.fn(),
  claimVoiceHold: vi.fn(),
  openVoiceHold: vi.fn(),
  incrementCredits: vi.fn(),
  createTransaction: vi.fn(),
  recordUsageEvent: vi.fn(),
  recordVoiceCall: vi.fn(),
  logInfo: vi.fn(),
  logError: vi.fn(),
}));
const { findSpendState, incrementSpend } = vi.hoisted(() => ({
  findSpendState: vi.fn(),
  incrementSpend: vi.fn(),
}));
vi.mock('../billing/keySpendMeter', () => ({
  keySpendMeterDb: {
    userApiKeys: { findSpendState, incrementSpend },
    oauthGrants: {
      findSpendState: vi.fn().mockResolvedValue(null),
      findSpendStateById: vi.fn().mockResolvedValue(null),
      incrementMonthlySpend: vi.fn().mockResolvedValue(undefined),
      incrementMonthlySpendById: vi.fn().mockResolvedValue(undefined),
    },
  },
}));
vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<object>()),
  withTransaction: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));
vi.mock('@bike4mind/database/models/billing/exchangeAttribution', () => ({
  warmExchangeAttribution: async () => undefined,
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { claimVoiceHold, openVoiceHold },
}));
// A user without createdAt predates the new-account spend cap, so reserveVoiceHold's cap check passes.
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  userRepository: { incrementCredits, findById: async (id: string) => ({ id }) },
}));
vi.mock('@bike4mind/database/models/billing/CreditTransactionModel', () => ({
  creditTransactionRepository: { createTransaction },
}));
vi.mock('@bike4mind/database/models/billing/UsageEventModel', () => ({
  usageEventRepository: { record: recordUsageEvent },
}));
vi.mock('@bike4mind/database/models/billing/VoiceCallModel', () => ({
  voiceCallRepository: { recordEnded: recordVoiceCall },
}));
// No samples and no settings rows: the spend cap reads defaults and never refuses here.
vi.mock('@bike4mind/database/models/billing/newAccountSpendCapAdapters', () => ({
  newAccountSpendCapAdapters: {
    adminSettings: { findAll: async () => [], findBySettingNames: async () => [] },
    personalSpendSince: async () => [],
  },
}));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    info(...args: unknown[]) {
      logInfo(...args);
    }
    error(...args: unknown[]) {
      logError(...args);
    }
    warn() {}
  },
}));

import {
  lastSeenAt,
  PROVIDER_LOOKUP_INTERACTIVE_TIMEOUT_MS,
  PROVIDER_LOOKUP_MIN_MS,
  reserveVoiceHold,
  settlePriorVoiceHold,
  settleVoiceHold,
  VOICE_HOLD_SETTLED_LOG,
  voiceHoldSettleTransactionId,
} from './settleVoiceHold';
import { MAX_SESSION_SECONDS, REALTIME_VOICE_HOLD_SECONDS, realtimeCreditsFloor } from './voiceSessionLimits';
import {
  PROVIDER_CONVERSATION_TIMEOUT_MS,
  type ProviderConversationReader,
  type ProviderConversationStatus,
} from './providerConversation';

const STARTED = new Date('2026-10-11T12:00:00Z');
const at = (seconds: number) => new Date(STARTED.getTime() + seconds * 1000);
const HOLD = { id: 's1', userId: 'u1', voiceReservedCredits: 600, voiceSessionStartedAt: STARTED };

describe('settleVoiceHold', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    claimVoiceHold.mockResolvedValue({ billedCredits: null });
    incrementCredits.mockResolvedValue(undefined);
    createTransaction.mockImplementation(async (_type: string, row: object) => ({ id: 'tx', ...row }));
    recordUsageEvent.mockResolvedValue(null);
    recordVoiceCall.mockResolvedValue(undefined);
    findSpendState.mockResolvedValue(null);
    incrementSpend.mockResolvedValue(undefined);
  });

  describe('per-key spend meter', () => {
    const PERIOD = /^\d{4}-\d{2}$/;

    it('meters the unrecorded settlement charge onto the claimed key', async () => {
      claimVoiceHold.mockResolvedValue({ billedCredits: null, payerId: 'payer', apiKeyId: 'key-1' });

      const result = await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end');

      expect(result).toMatchObject({ settled: true, chargedCredits: 120 });
      expect(incrementSpend).toHaveBeenCalledTimes(1);
      expect(incrementSpend).toHaveBeenCalledWith('key-1', 120, expect.stringMatching(PERIOD));
    });

    it('meters only the part realtime responses did not already record', async () => {
      claimVoiceHold.mockResolvedValue({ billedCredits: 100, apiKeyId: 'key-1' });

      const result = await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end');

      expect(result).toMatchObject({ settled: true, chargedCredits: 600 });
      expect(incrementSpend).toHaveBeenCalledWith('key-1', 500, expect.stringMatching(PERIOD));
    });

    it('meters nothing when the claim is lost', async () => {
      claimVoiceHold.mockResolvedValue(null);

      const result = await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end');

      expect(result).toEqual({ settled: false });
      expect(incrementSpend).not.toHaveBeenCalled();
    });

    it('meters nothing when no new usage was recorded', async () => {
      claimVoiceHold.mockResolvedValue({ billedCredits: null, apiKeyId: 'key-1' });

      await settleVoiceHold(HOLD, at(60), 'end');

      expect(incrementSpend).not.toHaveBeenCalled();
    });

    it('does not fail a committed settlement when the meter write throws', async () => {
      claimVoiceHold.mockResolvedValue({ billedCredits: null, apiKeyId: 'key-1' });
      incrementSpend.mockRejectedValue(new Error('mongo down'));

      await expect(settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end')).resolves.toMatchObject({
        settled: true,
      });
    });
  });

  describe('agent call usage event', () => {
    it('records an ElevenLabs call as a voice usage event of its uncapped connected seconds on the platform key', async () => {
      claimVoiceHold.mockResolvedValue({ billedCredits: null, payerId: 'payer', apiKeyId: 'key-1' });
      const seconds = MAX_SESSION_SECONDS + 120;

      await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(30) }, at(30 + seconds), 'end');

      expect(recordUsageEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: voiceHoldSettleTransactionId('s1', STARTED),
          userId: 'u1',
          ownerId: 'payer',
          ownerType: CreditHolderType.User,
          sessionId: 's1',
          feature: 'voice',
          provider: 'elevenlabs',
          model: 'elevenlabs',
          units: seconds,
          creditsCharged: 600,
          keySource: 'platform',
          apiKeyId: 'key-1',
          status: 'ok',
        })
      );
    });

    it('records nothing for a call that never connected, a realtime hold, or a lost claim', async () => {
      await settleVoiceHold(HOLD, at(60), 'end');
      claimVoiceHold.mockResolvedValue({ billedCredits: 100 });
      await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end');
      claimVoiceHold.mockResolvedValue(null);
      await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end');

      expect(recordUsageEvent).not.toHaveBeenCalled();
    });

    it('still settles when the usage event write fails', async () => {
      recordUsageEvent.mockRejectedValue(new Error('db down'));

      const result = await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end');

      expect(result).toMatchObject({ settled: true, chargedCredits: 120 });
    });
  });

  describe('finished call record', () => {
    it('records an agent call from its connect to the settlement, inside the settlement transaction', async () => {
      claimVoiceHold.mockResolvedValue({ billedCredits: null, payerId: 'payer' });

      await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(30) }, at(90), 'end');

      expect(recordVoiceCall).toHaveBeenCalledWith({
        userId: 'u1',
        sessionId: 's1',
        provider: 'elevenlabs',
        connectedAt: at(30),
        endedAt: at(90),
        chargedCredits: 120,
        holdStartedAt: STARTED,
      });
      expect(claimVoiceHold.mock.invocationCallOrder[0]).toBeLessThan(recordVoiceCall.mock.invocationCallOrder[0]);
      expect(recordVoiceCall.mock.invocationCallOrder[0]).toBeLessThan(logInfo.mock.invocationCallOrder[0]);
    });

    it('records a swept realtime call from its first billed response, not from the hold start', async () => {
      claimVoiceHold.mockResolvedValue({ billedCredits: 100 });

      await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(5) }, at(60), 'sweep', at(60));

      expect(recordVoiceCall).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'openai', connectedAt: at(5), endedAt: at(60) })
      );
    });

    it('records nothing for a realtime hold that never connected, though it pays its open-time floor', async () => {
      claimVoiceHold.mockResolvedValue({ billedCredits: 0 });

      const result = await settleVoiceHold(HOLD, at(60), 'end', at(60));

      expect(result).toMatchObject({ settled: true, chargedCredits: realtimeCreditsFloor(600, 60) });
      expect(realtimeCreditsFloor(600, 60)).toBeGreaterThan(0);
      expect(recordVoiceCall).not.toHaveBeenCalled();
    });

    it('keeps an uncharged row for a call whose provider record is not finished, spanning nothing', async () => {
      claimVoiceHold.mockResolvedValue({
        billedCredits: null,
        connectBy: at(120),
        providerConversationId: 'conv_1',
      });
      const readConversation: ProviderConversationReader = async () => ({ kind: 'unavailable', reason: 'timeout' });

      const result = await settleVoiceHold({ ...HOLD, voiceProviderConversationId: 'conv_1' }, at(5), 'end', at(5), {
        readConversation,
      });

      expect(result).toEqual({ settled: true, connected: false, chargedCredits: 0, refundedCredits: 600 });
      expect(recordVoiceCall).toHaveBeenCalledWith({
        userId: 'u1',
        sessionId: 's1',
        provider: 'elevenlabs',
        connectedAt: STARTED,
        endedAt: STARTED,
        chargedCredits: 0,
        holdStartedAt: STARTED,
        openConversationId: 'conv_1',
      });
      expect(recordUsageEvent).not.toHaveBeenCalled();
    });

    it('records how long a call a bootstrap replaces was still running, and bills it to its last beat', async () => {
      const hold = { ...HOLD, voiceConnectedAt: at(0), voiceLastActivityAt: at(60) };

      const result = await settleVoiceHold(hold, lastSeenAt(hold), 'bootstrap', at(85));

      expect(result).toMatchObject({ chargedCredits: 120 });
      expect(recordVoiceCall).toHaveBeenCalledWith(
        expect.objectContaining({ connectedAt: at(0), endedAt: at(60), usageEndedAt: at(85), chargedCredits: 120 })
      );
    });

    it('records nothing for a call that never connected or a lost claim', async () => {
      await settleVoiceHold(HOLD, at(60), 'end');
      claimVoiceHold.mockResolvedValue(null);
      await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end');

      expect(recordVoiceCall).not.toHaveBeenCalled();
    });

    it('fails the settlement, so the hold stays open for the sweep, when the record write fails transiently', async () => {
      const writeConflict = Object.assign(new Error('write conflict'), { errorLabels: ['TransientTransactionError'] });
      recordVoiceCall.mockRejectedValue(writeConflict);

      await expect(settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end')).rejects.toThrow(
        'write conflict'
      );

      expect(recordVoiceCall).toHaveBeenCalledTimes(1);
      expect(incrementCredits).not.toHaveBeenCalled();
      expect(logInfo).not.toHaveBeenCalled();
      expect(recordUsageEvent).not.toHaveBeenCalled();
      expect(findSpendState).not.toHaveBeenCalled();
    });

    it('fails the settlement when the record write loses its connection', async () => {
      recordVoiceCall.mockRejectedValue(Object.assign(new Error('socket closed'), { name: 'MongoNetworkError' }));

      await expect(settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end')).rejects.toThrow(
        'socket closed'
      );

      expect(recordVoiceCall).toHaveBeenCalledTimes(1);
      expect(incrementCredits).not.toHaveBeenCalled();
    });

    it('logs and settles without the row when the record write fails in a way no retry can fix', async () => {
      recordVoiceCall.mockRejectedValue(new Error('validation failed'));

      const settlement = await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'sweep');

      expect(settlement).toMatchObject({ settled: true, chargedCredits: 120, refundedCredits: 480 });
      expect(recordVoiceCall).toHaveBeenCalledTimes(1);
      expect(incrementCredits).toHaveBeenCalledTimes(1);
      expect(incrementCredits).toHaveBeenCalledWith('u1', 480);
      expect(logError).toHaveBeenCalledWith(
        'failed to record finished voice call, settling without it',
        expect.objectContaining({ sessionId: 's1' })
      );
    });

    it('rethrows a failure outside the record write without settling again', async () => {
      incrementCredits.mockRejectedValue(new Error('refund failed'));

      await expect(settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'sweep')).rejects.toThrow(
        'refund failed'
      );

      expect(claimVoiceHold).toHaveBeenCalledTimes(1);
      expect(recordVoiceCall).toHaveBeenCalledTimes(1);
    });

    it('writes one row and moves credits once when the same hold is settled again', async () => {
      const hold = { ...HOLD, voiceConnectedAt: at(0) };
      claimVoiceHold.mockResolvedValueOnce({ billedCredits: null }).mockResolvedValue(null);

      const first = await settleVoiceHold(hold, at(60), 'end');
      const repeat = await settleVoiceHold(hold, at(60), 'sweep');

      expect(first).toMatchObject({ settled: true, chargedCredits: 120 });
      expect(repeat).toEqual({ settled: false });
      expect(recordVoiceCall).toHaveBeenCalledTimes(1);
      expect(incrementCredits).toHaveBeenCalledTimes(1);
      expect(createTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('bills connected time from the connect, not from the hold start, and refunds the rest', async () => {
    const connected = { ...HOLD, voiceConnectedAt: at(30) };

    const result = await settleVoiceHold(connected, at(30 + MAX_SESSION_SECONDS / 3), 'end');

    expect(result).toEqual({ settled: true, connected: true, chargedCredits: 200, refundedCredits: 400 });
    expect(claimVoiceHold).toHaveBeenCalledWith('s1', STARTED);
    expect(incrementCredits).toHaveBeenCalledWith('u1', 400);
    expect(claimVoiceHold.mock.invocationCallOrder[0]).toBeLessThan(incrementCredits.mock.invocationCallOrder[0]);
  });

  describe('agent call connect grace', () => {
    // A 2,000-credit hold covers five minutes; its minimum is one minute of it, its grace two.
    const AGENT_HOLD = { ...HOLD, voiceReservedCredits: 2000 };
    beforeEach(() => {
      claimVoiceHold.mockResolvedValue({ billedCredits: null, minimumCredits: 400, connectBy: at(120) });
    });

    it('bills a 45 s call after a short wait at its one-minute minimum', async () => {
      const result = await settleVoiceHold({ ...AGENT_HOLD, voiceConnectedAt: at(20) }, at(65), 'end');

      expect(result).toEqual({ settled: true, connected: true, chargedCredits: 400, refundedCredits: 1600 });
    });

    it('bills a call that connected after the grace from the end of the grace', async () => {
      const result = await settleVoiceHold({ ...AGENT_HOLD, voiceConnectedAt: at(240) }, at(285), 'end');

      // 165 s of a 300 s hold.
      expect(result).toMatchObject({ chargedCredits: 1100, refundedCredits: 900 });
      expect(recordVoiceCall).toHaveBeenCalledWith(expect.objectContaining({ connectedAt: at(120) }));
    });

    it('bills a call with no connect beat from the end of the grace', async () => {
      const result = await settleVoiceHold(AGENT_HOLD, at(120 + 180), 'end');

      expect(result).toMatchObject({ connected: true, chargedCredits: 1200, refundedCredits: 800 });
    });

    it('charges nothing for a call with no connect beat that ends within the grace', async () => {
      const result = await settleVoiceHold(AGENT_HOLD, at(60), 'end');

      expect(result).toEqual({ settled: true, connected: false, chargedCredits: 0, refundedCredits: 2000 });
      expect(recordVoiceCall).not.toHaveBeenCalled();
    });

    it('the sweep bills a call that reported nothing at its minimum, as its end was never seen', async () => {
      const result = await settleVoiceHold(AGENT_HOLD, lastSeenAt(AGENT_HOLD), 'sweep');

      expect(result).toMatchObject({ connected: true, chargedCredits: 400, refundedCredits: 1600 });
      expect(recordVoiceCall).toHaveBeenCalledWith(
        expect.objectContaining({ connectedAt: at(120), endedAt: at(120), chargedCredits: 400 })
      );
    });

    it('a new call over a hold that reported nothing bills it at its minimum', async () => {
      const result = await settleVoiceHold(AGENT_HOLD, lastSeenAt(AGENT_HOLD), 'bootstrap');

      expect(result).toMatchObject({ connected: true, chargedCredits: 400, refundedCredits: 1600 });
    });

    it('the sweep bills a call whose one connect beat is also its last at its minimum', async () => {
      const hold = { ...AGENT_HOLD, voiceConnectedAt: at(90), voiceLastActivityAt: at(90) };

      const result = await settleVoiceHold(hold, lastSeenAt(hold), 'sweep');

      expect(result).toMatchObject({ connected: true, chargedCredits: 400, refundedCredits: 1600 });
    });
  });

  describe("provider's conversation record", () => {
    // A 2,000-credit hold covers five minutes; its minimum is one minute of it, its grace two.
    const PROVIDER_HOLD = { ...HOLD, voiceReservedCredits: 2000, voiceProviderConversationId: 'conv_1' };
    const recorded = (
      seconds: number,
      status: ProviderConversationStatus = 'done',
      startedAt: Date = at(30)
    ): ProviderConversationReader =>
      vi.fn(async () => ({
        kind: 'found' as const,
        conversation: { status, startedAt, durationSeconds: seconds },
      }));
    beforeEach(() => {
      claimVoiceHold.mockResolvedValue({
        billedCredits: null,
        minimumCredits: 400,
        connectBy: at(120),
        providerConversationId: 'conv_1',
      });
    });

    it("bills the provider's recorded duration over the connect beats", async () => {
      const readConversation = recorded(90);

      // Beats say connected from 0 s to 270 s; the provider recorded a 90 s conversation.
      const result = await settleVoiceHold({ ...PROVIDER_HOLD, voiceConnectedAt: at(0) }, at(270), 'end', at(270), {
        readConversation,
      });

      expect(readConversation).toHaveBeenCalledWith('conv_1', { timeoutMs: PROVIDER_LOOKUP_INTERACTIVE_TIMEOUT_MS });
      expect(result).toEqual({ settled: true, connected: true, chargedCredits: 600, refundedCredits: 1400 });
      expect(recordVoiceCall).toHaveBeenCalledWith(expect.objectContaining({ connectedAt: at(30), endedAt: at(120) }));
      expect(recordVoiceCall.mock.calls[0][0]).not.toHaveProperty('openConversationId');
      expect(recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({ units: 90 }));
      expect(logInfo).toHaveBeenCalledWith(
        VOICE_HOLD_SETTLED_LOG,
        expect.objectContaining({ billingBasis: 'provider', chargedCredits: 600 })
      );
    });

    it("bills the provider's recorded 3 minutes when no connect time was recorded locally", async () => {
      // No connect or activity beat ever arrived, so the sweep's last-seen time is the hold start.
      const result = await settleVoiceHold(PROVIDER_HOLD, lastSeenAt(PROVIDER_HOLD), 'sweep', at(900), {
        readConversation: recorded(180),
      });

      expect(result).toEqual({ settled: true, connected: true, chargedCredits: 1200, refundedCredits: 800 });
    });

    it('caps the provider duration at the hold and keeps the one-minute minimum', async () => {
      const long = await settleVoiceHold(PROVIDER_HOLD, at(60), 'end', at(60), { readConversation: recorded(900) });
      expect(long).toMatchObject({ chargedCredits: 2000, refundedCredits: 0 });

      const short = await settleVoiceHold(PROVIDER_HOLD, at(60), 'end', at(60), { readConversation: recorded(12) });
      expect(short).toMatchObject({ connected: true, chargedCredits: 400, refundedCredits: 1600 });
    });

    it('charges nothing for a finished conversation the provider recorded no time for', async () => {
      const result = await settleVoiceHold({ ...PROVIDER_HOLD, voiceConnectedAt: at(0) }, at(200), 'end', at(200), {
        readConversation: recorded(0, 'failed'),
      });

      expect(result).toEqual({ settled: true, connected: false, chargedCredits: 0, refundedCredits: 2000 });
    });

    it('bills a conversation still running at its end from its recorded start to now', async () => {
      const result = await settleVoiceHold(PROVIDER_HOLD, at(30 + 150), 'end', at(30 + 150), {
        readConversation: recorded(0, 'in-progress'),
      });

      expect(result).toMatchObject({ connected: true, chargedCredits: 1000 });
      expect(recordVoiceCall).toHaveBeenCalledWith(expect.objectContaining({ openConversationId: 'conv_1' }));
    });

    it('falls back to the connect-beat rule for a record the sweep still finds running', async () => {
      // Long past the longest call, where billing a running record to now would take the whole hold.
      const result = await settleVoiceHold(
        { ...PROVIDER_HOLD, voiceConnectedAt: at(20), voiceLastActivityAt: at(200) },
        at(200),
        'sweep',
        at(3600),
        { readConversation: recorded(0, 'in-progress') }
      );

      expect(result).toMatchObject({ chargedCredits: 1200, refundedCredits: 800 });
      expect(logInfo).toHaveBeenCalledWith(
        VOICE_HOLD_SETTLED_LOG,
        expect.objectContaining({ billingBasis: 'connect_beat' })
      );
    });

    it('falls back to the connect-beat rule for a record a bootstrap still finds running', async () => {
      // A new call opening long after an unended one, where billing a running record to now would take the whole hold.
      const result = await settleVoiceHold(
        { ...PROVIDER_HOLD, voiceConnectedAt: at(20), voiceLastActivityAt: at(200) },
        at(200),
        'bootstrap',
        at(3600),
        { readConversation: recorded(0, 'in-progress') }
      );

      expect(result).toMatchObject({ chargedCredits: 1200, refundedCredits: 800 });
      expect(logInfo).toHaveBeenCalledWith(
        VOICE_HOLD_SETTLED_LOG,
        expect.objectContaining({ billingBasis: 'connect_beat' })
      );
    });

    it('gives the sweep the full read timeout when it sets no deadline', async () => {
      const readConversation = recorded(90);

      await settleVoiceHold(PROVIDER_HOLD, lastSeenAt(PROVIDER_HOLD), 'sweep', at(900), { readConversation });

      expect(readConversation).toHaveBeenCalledWith('conv_1', { timeoutMs: PROVIDER_CONVERSATION_TIMEOUT_MS });
    });

    it("skips the read past the caller's lookup deadline and cuts the read to fit before it", async () => {
      const spent = recorded(90);
      const late = await settleVoiceHold({ ...PROVIDER_HOLD, voiceConnectedAt: at(20) }, at(200), 'sweep', at(200), {
        readConversation: spent,
        lookupDeadline: new Date(Date.now() + PROVIDER_LOOKUP_MIN_MS - 1),
      });
      expect(spent).not.toHaveBeenCalled();
      expect(late).toMatchObject({ chargedCredits: 1200 });

      const tight = recorded(90);
      await settleVoiceHold({ ...PROVIDER_HOLD, voiceConnectedAt: at(20) }, at(200), 'sweep', at(200), {
        readConversation: tight,
        lookupDeadline: new Date(Date.now() + 2_000),
      });
      const [, options] = vi.mocked(tight).mock.calls[0];
      expect(options?.timeoutMs).toBeGreaterThan(0);
      expect(options?.timeoutMs).toBeLessThanOrEqual(2_000);
    });

    it('falls back to the connect-beat rule when the lookup is unavailable or throws', async () => {
      const unavailable: ProviderConversationReader = vi.fn(async () => ({
        kind: 'unavailable' as const,
        reason: 'status 503',
      }));
      const down = await settleVoiceHold({ ...PROVIDER_HOLD, voiceConnectedAt: at(20) }, at(200), 'end', at(200), {
        readConversation: unavailable,
      });
      // 180 s from the connect beat, as without a provider record.
      expect(down).toMatchObject({ connected: true, chargedCredits: 1200, refundedCredits: 800 });

      const throwing: ProviderConversationReader = vi.fn(async () => {
        throw new Error('socket hang up');
      });
      const thrown = await settleVoiceHold(PROVIDER_HOLD, at(120 + 180), 'end', at(300), {
        readConversation: throwing,
      });
      // No beat: billed from the end of the grace, never free and never the whole hold.
      expect(thrown).toMatchObject({ connected: true, chargedCredits: 1200, refundedCredits: 800 });
      expect(logInfo).toHaveBeenCalledWith(
        VOICE_HOLD_SETTLED_LOG,
        expect.objectContaining({ billingBasis: 'connect_beat' })
      );
    });

    it('falls back to the connect-beat rule for a conversation the provider has not seen start', async () => {
      const result = await settleVoiceHold({ ...PROVIDER_HOLD, voiceConnectedAt: at(20) }, at(200), 'end', at(200), {
        readConversation: recorded(0, 'initiated'),
      });

      expect(result).toMatchObject({ chargedCredits: 1200 });
    });

    // A backstop: a real claim always carries the hold's own id (see the replaced-hold e2e test).
    it('ignores a record for any conversation but the one bound to the claimed hold', async () => {
      claimVoiceHold.mockResolvedValue({
        billedCredits: null,
        minimumCredits: 400,
        connectBy: at(120),
        providerConversationId: 'conv_other',
      });

      const result = await settleVoiceHold({ ...PROVIDER_HOLD, voiceConnectedAt: at(20) }, at(200), 'end', at(200), {
        readConversation: recorded(30),
      });

      // The 30 s record is not this hold's: 180 s from the connect beat instead.
      expect(result).toMatchObject({ chargedCredits: 1200 });
    });

    it('does not look anything up for a hold with no bound conversation', async () => {
      const readConversation = recorded(30);

      await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end', at(60), { readConversation });

      expect(readConversation).not.toHaveBeenCalled();
    });
  });

  it('charges nothing for a call that never connected', async () => {
    const result = await settleVoiceHold(HOLD, at(MAX_SESSION_SECONDS), 'end');

    expect(result).toEqual({ settled: true, connected: false, chargedCredits: 0, refundedCredits: 600 });
    expect(incrementCredits).toHaveBeenCalledWith('u1', 600);
  });

  it('charges the whole hold, and refunds nothing, past the longest call', async () => {
    const connected = { ...HOLD, voiceConnectedAt: at(0) };

    const result = await settleVoiceHold(connected, at(MAX_SESSION_SECONDS * 3), 'sweep');

    expect(result).toMatchObject({ chargedCredits: 600, refundedCredits: 0 });
    expect(incrementCredits).not.toHaveBeenCalled();
  });

  it('keeps what realtime responses already drew from the hold, even with no open time', async () => {
    claimVoiceHold.mockResolvedValue({ billedCredits: 250 });

    const result = await settleVoiceHold(HOLD, STARTED, 'sweep', STARTED);

    expect(result).toEqual({ settled: true, connected: true, chargedCredits: 250, refundedCredits: 350 });
  });

  it('never settles a realtime hold below its open-time floor, so a silent call still pays', async () => {
    claimVoiceHold.mockResolvedValue({ billedCredits: 0 });
    const openFor = REALTIME_VOICE_HOLD_SECONDS / 2;

    const result = await settleVoiceHold(HOLD, at(openFor), 'sweep', at(openFor));

    expect(result).toMatchObject({ chargedCredits: realtimeCreditsFloor(600, openFor), refundedCredits: 300 });
  });

  it('bills a silent realtime hold up to the settlement, not up to its last client frame', async () => {
    claimVoiceHold.mockResolvedValue({ billedCredits: 0 });
    // The client stopped sending frames a minute in; the sweep runs past the hold's window.
    const silent = { ...HOLD, voiceConnectedAt: at(5), voiceLastActivityAt: at(60) };

    const result = await settleVoiceHold(silent, at(60), 'sweep', at(REALTIME_VOICE_HOLD_SECONDS + 600));

    expect(result).toMatchObject({ chargedCredits: 600, refundedCredits: 0 });
    expect(incrementCredits).not.toHaveBeenCalled();
  });

  it('refunds and records the settlement to the user who paid the hold', async () => {
    claimVoiceHold.mockResolvedValue({ billedCredits: null, payerId: 'payer' });

    await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end');

    expect(incrementCredits).toHaveBeenCalledWith('payer', 480);
    expect(createTransaction).toHaveBeenCalledWith(
      'realtime_voice_usage',
      expect.objectContaining({ ownerId: 'payer', credits: -120 })
    );
  });

  it('refunds nothing on a realtime hold whose responses billed past it', async () => {
    claimVoiceHold.mockResolvedValue({ billedCredits: 900 });

    const result = await settleVoiceHold(HOLD, at(60), 'sweep');

    expect(result).toMatchObject({ chargedCredits: 600, refundedCredits: 0 });
    expect(incrementCredits).not.toHaveBeenCalled();
  });

  it('moves no credits when another settler claimed the hold first', async () => {
    claimVoiceHold.mockResolvedValue(null);

    expect(await settleVoiceHold(HOLD, at(10), 'sweep')).toEqual({ settled: false });
    expect(incrementCredits).not.toHaveBeenCalled();
    expect(logInfo).not.toHaveBeenCalled();
  });

  it('writes one aggregatable line per settlement', async () => {
    await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'sweep');

    expect(logInfo).toHaveBeenCalledTimes(1);
    expect(logInfo).toHaveBeenCalledWith(VOICE_HOLD_SETTLED_LOG, {
      source: 'sweep',
      userId: 'u1',
      sessionId: 's1',
      holdCredits: 600,
      chargedCredits: 120,
      refundedCredits: 480,
      connected: true,
      billingBasis: 'connect_beat',
    });
  });

  it('rethrows a failed refund without logging a settlement', async () => {
    const failure = new Error('db blip');
    incrementCredits.mockRejectedValue(failure);

    await expect(settleVoiceHold({ ...HOLD, voiceConnectedAt: at(5) }, at(50), 'sweep')).rejects.toBe(failure);
    expect(createTransaction).not.toHaveBeenCalled();
    expect(logInfo).not.toHaveBeenCalled();
  });

  it('records the connected-time charge as one ledger row keyed on the hold', async () => {
    await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end');

    expect(createTransaction).toHaveBeenCalledTimes(1);
    expect(createTransaction).toHaveBeenCalledWith(
      'realtime_voice_usage',
      expect.objectContaining({
        ownerId: 'u1',
        sessionId: 's1',
        credits: -120,
        transactionId: voiceHoldSettleTransactionId('s1', STARTED),
      })
    );
  });

  it('records only the part of a realtime charge its responses did not already record', async () => {
    claimVoiceHold.mockResolvedValue({ billedCredits: 0 });
    const openFor = REALTIME_VOICE_HOLD_SECONDS / 2;

    await settleVoiceHold(HOLD, at(openFor), 'sweep', at(openFor));
    expect(createTransaction).toHaveBeenCalledWith(
      'realtime_voice_usage',
      expect.objectContaining({ credits: -realtimeCreditsFloor(600, openFor) })
    );

    createTransaction.mockClear();
    claimVoiceHold.mockResolvedValue({ billedCredits: 250 });
    await settleVoiceHold(HOLD, STARTED, 'sweep', STARTED);
    expect(createTransaction).not.toHaveBeenCalled();
  });

  it('reports nothing settled when the hold already has its settlement row', async () => {
    createTransaction.mockResolvedValue(null);

    expect(await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(60), 'end')).toEqual({ settled: false });
    expect(logInfo).not.toHaveBeenCalled();
  });

  it('leaves the hold alone when there is nothing to refund', async () => {
    await settleVoiceHold({ ...HOLD, voiceConnectedAt: at(0) }, at(MAX_SESSION_SECONDS), 'end');

    expect(incrementCredits).not.toHaveBeenCalled();
  });
});

describe('reserveVoiceHold', () => {
  const RESERVE = {
    userId: 'u1',
    sessionId: 's1',
    priorStartedAt: null,
    reservedCredits: 600,
    startedAt: STARTED,
    realtime: true,
    unaffordable: () => new Error('insufficient credits'),
    organizationId: null,
    spendFreezes: { findActiveForSubject },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    findActiveForSubject.mockResolvedValue(null);
    openVoiceHold.mockResolvedValue(true);
    incrementCredits.mockResolvedValue(undefined);
  });

  it('takes the reserve only once the hold is open', async () => {
    expect(await reserveVoiceHold(RESERVE)).toBe(true);

    expect(openVoiceHold).toHaveBeenCalledWith('s1', null, {
      voiceReservedCredits: 600,
      voiceSessionStartedAt: STARTED,
      realtime: true,
      payerId: 'u1',
    });
    expect(incrementCredits).toHaveBeenCalledWith('u1', -600);
    expect(openVoiceHold.mock.invocationCallOrder[0]).toBeLessThan(incrementCredits.mock.invocationCallOrder[0]);
  });

  it('takes nothing when a concurrent bootstrap opened the hold first', async () => {
    openVoiceHold.mockResolvedValue(false);

    expect(await reserveVoiceHold(RESERVE)).toBe(false);
    expect(incrementCredits).not.toHaveBeenCalled();
  });

  it("throws the caller's error when the balance no longer covers the reserve", async () => {
    incrementCredits.mockResolvedValue({ currentCredits: -1 });

    await expect(reserveVoiceHold(RESERVE)).rejects.toThrow('insufficient credits');
  });

  it.each([
    ['a frozen user', {}, { userId: 'u1', organizationId: null, apiKeyId: null }],
    ['a frozen API key', { apiKeyId: 'key-1' }, { userId: 'u1', organizationId: null, apiKeyId: 'key-1' }],
  ])('refuses %s with nothing moved, credits enforced or not', async (_label, extra, subject) => {
    findActiveForSubject.mockResolvedValue({ scopeType: 'User', frozenAt: new Date(), reason: 'test freeze' });

    for (const reservedCredits of [600, null]) {
      await expect(reserveVoiceHold({ ...RESERVE, ...extra, reservedCredits })).rejects.toMatchObject({
        statusCode: 403,
        additionalInfo: { errorCode: 'spend_frozen' },
      });
    }
    expect(findActiveForSubject).toHaveBeenCalledWith(subject);
    expect(openVoiceHold).not.toHaveBeenCalled();
    expect(incrementCredits).not.toHaveBeenCalled();
  });

  it('checks the key, the organization and the acting user for an org-billed key', async () => {
    await reserveVoiceHold({
      ...RESERVE,
      apiKeyId: 'key-1',
      apiKeyBillingOwnerType: CreditHolderType.Organization,
      organizationId: 'org-1',
    });

    expect(findActiveForSubject).toHaveBeenCalledWith({ userId: 'u1', organizationId: 'org-1', apiKeyId: 'key-1' });
  });

  it('lets a read error propagate with nothing moved', async () => {
    findActiveForSubject.mockRejectedValue(new Error('db down'));

    await expect(reserveVoiceHold(RESERVE)).rejects.toThrow('db down');
    expect(openVoiceHold).not.toHaveBeenCalled();
    expect(incrementCredits).not.toHaveBeenCalled();
  });

  it('opens a hold without touching the balance when credits are not enforced', async () => {
    expect(await reserveVoiceHold({ ...RESERVE, reservedCredits: null })).toBe(true);
    expect(incrementCredits).not.toHaveBeenCalled();
  });
});

describe('lastSeenAt', () => {
  it('prefers the last activity, then the connect, then the hold start', () => {
    expect(lastSeenAt({ ...HOLD, voiceConnectedAt: at(5), voiceLastActivityAt: at(90) })).toEqual(at(90));
    expect(lastSeenAt({ ...HOLD, voiceConnectedAt: at(5) })).toEqual(at(5));
    expect(lastSeenAt(HOLD)).toEqual(STARTED);
  });
});

describe('settlePriorVoiceHold', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    claimVoiceHold.mockResolvedValue({ billedCredits: null });
    incrementCredits.mockResolvedValue(undefined);
    createTransaction.mockImplementation(async (_type: string, row: object) => ({ id: 'tx', ...row }));
  });

  it('settles an open hold up to when its call was last seen', async () => {
    const result = await settlePriorVoiceHold({ ...HOLD, voiceConnectedAt: at(0), voiceLastActivityAt: at(60) });

    expect(result).toMatchObject({ settled: true, chargedCredits: 120, refundedCredits: 480 });
    expect(logInfo).toHaveBeenCalledWith(VOICE_HOLD_SETTLED_LOG, expect.objectContaining({ source: 'bootstrap' }));
  });

  it('does nothing on a session with no open hold', async () => {
    expect(await settlePriorVoiceHold({ id: 's1', userId: 'u1', voiceReservedCredits: null })).toEqual({
      settled: false,
    });
    expect(claimVoiceHold).not.toHaveBeenCalled();
  });
});
