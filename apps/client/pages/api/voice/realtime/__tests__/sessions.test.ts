// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  HTTPError,
  TooManyRequestsError,
  VOICE_FREE_DAILY_LIMIT_ERROR_CODE,
  VOICE_FREE_PAUSED_ERROR_CODE,
} from '@bike4mind/common';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const SESSION_ID = '0123456789abcdef01234567';

const h = vi.hoisted(() => ({
  postHandler: null as null | RouteHandler,
  settings: {} as Record<string, unknown>,
  findSession: vi.fn(),
  activeCalls: vi.fn(),
  createSession: vi.fn(),
  createAdmission: vi.fn(),
  admissionAssert: vi.fn(),
  mintToken: vi.fn(),
  assertAgent: vi.fn(),
  reserve: vi.fn(),
  settlePrior: vi.fn(),
  refusal: vi.fn(),
  frozen: vi.fn(),
  admitCall: vi.fn(),
  refuseFree: vi.fn(),
  admitDaily: vi.fn(),
  releaseStart: vi.fn(),
  releaseSlot: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    post: (fn: RouteHandler) => {
      h.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/ai/AgentModel', () => ({ agentRepository: {} }));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({ fabFileRepository: {} }));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ projectRepository: {} }));
vi.mock('@bike4mind/database/models/billing/SpendFreezeModel', () => ({ spendFreezeRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: { cache: true } }));
vi.mock('@bike4mind/server-utils/voice/voicePlanUsage', () => ({ refuseFreeVoiceWhenPlanLow: h.refuseFree }));
vi.mock('@bike4mind/server-utils/voice/voiceDailyLimit', () => ({ admitFreeVoiceCall: h.admitDaily }));
vi.mock('@bike4mind/server-utils/voice/voiceCallCapacity', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/voice/voiceCallCapacity')>()),
  admitVoiceCall: h.admitCall,
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { findByIdAndUserId: h.findSession, countActiveVoiceSessionsByUserId: h.activeCalls },
}));
vi.mock('@bike4mind/services/sessionService/create', () => ({ createSession: h.createSession }));
vi.mock('@bike4mind/services/creditService', () => ({ assertSpendNotFrozen: h.frozen }));
vi.mock('@bike4mind/server-utils/billing/spendFreezeSubject', () => ({
  billedOrganizationIdForFreeze: () => null,
  spendFreezeSubjectForRequest: () => ({}),
}));
vi.mock('@bike4mind/utils/settings', () => ({
  // Only the settings a route names are read, so one it leaves out has no value here either.
  getSettingsMap: vi.fn(async (_db: unknown, { names }: { names: string[] }) =>
    Object.fromEntries(names.map(name => [name, h.settings[name]]))
  ),
  getSettingsValue: (name: string, settings: Record<string, unknown>) => settings[name],
}));
vi.mock('@bike4mind/voice', () => ({
  estimateElevenLabsConversationalCost: () => ({ creditsToReserve: 100 }),
}));
vi.mock('@bike4mind/server-utils/billing/modelAdmission', () => ({
  createModelAdmission: h.createAdmission.mockImplementation(async () => ({ assert: h.admissionAssert })),
}));
vi.mock('@bike4mind/server-utils/voice/settleVoiceHold', () => ({
  reserveVoiceHold: h.reserve,
  settlePriorVoiceHold: h.settlePrior,
}));
vi.mock('@server/managers/sessionOrigin', () => ({ resolveSessionOrigin: () => ({ channel: 'web' }) }));
vi.mock('@bike4mind/server-utils/auth/assertAiAccessAllowed', () => ({ assertAiAccessAllowed: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({ admitRequestCompletion: vi.fn() }));
vi.mock('@bike4mind/server-utils/billing/newAccountSpendCapWithAlert', () => ({
  newAccountSpendCapAdaptersWithAlert: {},
}));
vi.mock('@bike4mind/server-utils/billing/userLimitEvents', () => ({ recordVoiceRefusal: h.refusal }));
vi.mock('@server/voice/realtimeVoiceAgent', () => {
  class RealtimeAgentNotReadyError extends Error {}
  return {
    RealtimeAgentNotReadyError,
    mintRealtimeConversationToken: h.mintToken,
    assertRealtimeAgentReady: h.assertAgent,
  };
});

await import('../sessions');
const { RealtimeAgentNotReadyError } = await import('@server/voice/realtimeVoiceAgent');
const { voiceCapacityReachedError } = await import('@bike4mind/server-utils/voice/voiceCallCapacity');

// Provider errors carry the HTTP status (ElevenLabsRequestError / VoiceProviderHttpError).
const providerError = (message: string, status: number) => Object.assign(new Error(message), { status });
let logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
const post = async (body: Record<string, unknown> = { sessionId: SESSION_ID }, credits = 1000) => {
  const { req, res } = createMocks({ method: 'POST', body });
  logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
  Object.assign(req, { user: { id: 'user-1', currentCredits: credits }, logger });
  await h.postHandler!(req, res);
  return res;
};

describe('POST /api/voice/realtime/sessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.settings = {
      voiceRealtimeEnabled: true,
      voiceRealtimeAgentId: 'agent-1',
      enforceCredits: true,
      elevenLabsServerApiKey: 'el-key',
      voicePlatformMaxConcurrentCalls: 10,
      voicePaidReservedCalls: 2,
      freeTierDailyVoiceMinutes: 10,
    };
    h.admitCall.mockResolvedValue({ slotId: 'slot-1', release: h.releaseSlot });
    h.admitDaily.mockResolvedValue({ release: h.releaseStart });
    h.findSession.mockResolvedValue({ id: SESSION_ID, voiceSessionStartedAt: null });
    h.activeCalls.mockResolvedValue(0);
    h.mintToken.mockResolvedValue({ token: 'conv-token', conversationId: 'conv_abc' });
    h.assertAgent.mockResolvedValue({ voiceOverride: false, liveVoiceLabels: [] });
    h.reserve.mockResolvedValue(true);
  });

  it("opens a hold on the caller's notebook and returns the token to connect with", async () => {
    const res = await post();

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      sessionId: SESSION_ID,
      isNewSession: false,
      conversationToken: 'conv-token',
      voiceOverride: false,
      liveVoiceLabels: [],
    });
    expect(h.findSession).toHaveBeenCalledWith(SESSION_ID, 'user-1');
    expect(h.mintToken).toHaveBeenCalledWith('el-key', 'agent-1');
    expect(h.assertAgent).toHaveBeenCalledWith('el-key', 'agent-1');
    expect(h.admissionAssert).toHaveBeenCalledWith('elevenlabs');
    expect(h.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', sessionId: SESSION_ID, reservedCredits: 100, realtime: false })
    );
  });

  it('admits the call as conversational voice, not through an API key', async () => {
    await post();
    expect(h.createAdmission).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'user-1' }),
      undefined,
      false,
      { feature: 'voiceConversation', viaApiKey: false }
    );
    expect(h.admissionAssert).toHaveBeenCalledExactlyOnceWith('elevenlabs');
  });

  it('opens the hold not yet connected, at no less than a minute of the reserve once it connects', async () => {
    await post();

    // The microphone prompt and the provider handshake come after this: billing starts at the
    // browser's connect beat, or two minutes after the hold opens if that is sooner.
    expect(h.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ reservedCredits: 100, minimumCredits: 20, connectGraceSeconds: 120 })
    );
    expect(h.reserve.mock.calls[0][0]).not.toHaveProperty('connectedFromStart');
  });

  it("binds the hold to the conversation id from the provider's token response, never the browser's", async () => {
    const res = await post({ sessionId: SESSION_ID, conversationId: 'conv_forged' });

    expect(res._getStatusCode()).toBe(200);
    expect(h.reserve).toHaveBeenCalledWith(expect.objectContaining({ providerConversationId: 'conv_abc' }));
    expect(res._getJSONData()).not.toHaveProperty('conversationId');
  });

  it('opens the hold without a conversation id when the token response carries none', async () => {
    h.mintToken.mockResolvedValue({ token: 'conv-token', conversationId: null });

    await post();

    expect(h.reserve.mock.calls[0][0]).not.toHaveProperty('providerConversationId');
  });

  it('tells the browser the agent accepts a caller-chosen voice and which voices it can move to', async () => {
    h.assertAgent.mockResolvedValue({ voiceOverride: true, liveVoiceLabels: ['Sarah', 'Roger'] });

    const res = await post();

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ voiceOverride: true, liveVoiceLabels: ['Sarah', 'Roger'] });
  });

  it('settles a call left open on the notebook before reserving over it', async () => {
    const startedAt = new Date('2026-10-12T12:00:00.000Z');
    const session = { id: SESSION_ID, voiceSessionStartedAt: startedAt };
    h.findSession.mockResolvedValue(session);

    await post();

    expect(h.settlePrior).toHaveBeenCalledWith(session);
    expect(h.settlePrior.mock.invocationCallOrder[0]).toBeLessThan(h.reserve.mock.invocationCallOrder[0]);
    expect(h.reserve).toHaveBeenCalledWith(expect.objectContaining({ priorStartedAt: startedAt }));
  });

  it('makes a notebook for a call started outside one', async () => {
    h.createSession.mockResolvedValue({ id: 'new-session', voiceSessionStartedAt: null });

    const res = await post({});

    expect(res._getJSONData()).toMatchObject({ sessionId: 'new-session', isNewSession: true });
    expect(h.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      { name: 'Voice call' },
      expect.anything(),
      { origin: { channel: 'web' } }
    );
  });

  it('makes no notebook for a call the provider refuses', async () => {
    h.mintToken.mockRejectedValue(new Error('refused'));
    await expect(post({})).rejects.toMatchObject({ statusCode: 503 });
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('opens the hold without a reserve when credits are not enforced', async () => {
    h.settings.enforceCredits = false;
    await post(undefined, 0);
    expect(h.reserve).toHaveBeenCalledWith(expect.objectContaining({ reservedCredits: null, minimumCredits: null }));
  });

  it('refuses while the switch is off', async () => {
    h.settings.voiceRealtimeEnabled = false;
    await expect(post()).rejects.toMatchObject({ statusCode: 403 });
    expect(h.mintToken).not.toHaveBeenCalled();
  });

  it.each(['voiceRealtimeAgentId', 'elevenLabsServerApiKey'])('answers 503 without %s', async name => {
    h.settings[name] = '';
    await expect(post()).rejects.toMatchObject({ statusCode: 503 });
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it('refuses a caller with no credits, and one who cannot cover the hold', async () => {
    await expect(post(undefined, 0)).rejects.toMatchObject({ statusCode: 422 });
    await expect(post(undefined, 99)).rejects.toMatchObject({ statusCode: 422 });
    expect(h.refusal).toHaveBeenCalledTimes(2);
    expect(h.mintToken).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it('refuses a third concurrent call', async () => {
    h.activeCalls.mockResolvedValue(2);
    await expect(post()).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: 'voice_user_limit' },
    });
    expect(h.admitCall).not.toHaveBeenCalled();
  });

  it('takes a platform call slot with the admin limits, stores it on the hold, and keeps it for the call', async () => {
    await post();
    expect(h.admitCall).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({ id: 'user-1' }),
        limits: { maxConcurrentCalls: 10, freeMaxConcurrentCalls: 8 },
        store: { cache: true },
        route: 'realtime',
      })
    );
    expect(h.reserve).toHaveBeenCalledWith(expect.objectContaining({ callSlotId: 'slot-1' }));
    expect(h.releaseSlot).not.toHaveBeenCalled();
  });

  it('checks the free-tier pause for the caller before the platform call cap', async () => {
    await post();
    expect(h.refuseFree).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: 'user-1' }), route: 'realtime' })
    );
    expect(h.refuseFree.mock.invocationCallOrder[0]).toBeLessThan(h.admitCall.mock.invocationCallOrder[0]);
  });

  it('refuses a paused free account with 403 voice_free_paused before a slot, the provider, a notebook or a hold', async () => {
    h.refuseFree.mockRejectedValueOnce(
      new HTTPError(403, 'Voice is paused for free accounts', { errorCode: VOICE_FREE_PAUSED_ERROR_CODE })
    );
    await expect(post()).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: 'voice_free_paused' },
    });
    expect(h.admitCall).not.toHaveBeenCalled();
    expect(h.mintToken).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it.each([
    [{ dailyLimit: 30, maxConcurrent: 4 }, 30, 4],
    [{ dailyLimit: 0, maxConcurrent: 0 }, 0, 0],
  ])('holds free callers to the limits of the voice rule %j', async (voiceConversation, limitMinutes, freeMax) => {
    h.settings.freeTierFeatureAccess = { voiceConversation };
    await post();
    expect(h.admitDaily).toHaveBeenCalledWith(expect.objectContaining({ limitMinutes }));
    expect(h.admitCall).toHaveBeenCalledWith(
      expect.objectContaining({ limits: { maxConcurrentCalls: 10, freeMaxConcurrentCalls: freeMax } })
    );
  });

  it('checks the daily voice limit with the slot taken, before the provider', async () => {
    await post();
    expect(h.admitDaily).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({ id: 'user-1' }),
        limitMinutes: 10,
        enforceCredits: true,
        store: { cache: true },
        route: 'realtime',
      })
    );
    expect(h.admitDaily.mock.invocationCallOrder[0]).toBeGreaterThan(h.admitCall.mock.invocationCallOrder[0]);
    expect(h.admitDaily.mock.invocationCallOrder[0]).toBeLessThan(h.mintToken.mock.invocationCallOrder[0]);
  });

  it('refuses with 429 voice_free_daily_limit, frees the slot, and calls no provider and opens no notebook or hold', async () => {
    h.findSession.mockResolvedValue({ id: SESSION_ID, voiceSessionStartedAt: new Date() });
    h.admitDaily.mockRejectedValueOnce(
      new TooManyRequestsError('limit', { errorCode: VOICE_FREE_DAILY_LIMIT_ERROR_CODE })
    );
    await expect(post()).rejects.toMatchObject({
      statusCode: 429,
      additionalInfo: { errorCode: 'voice_free_daily_limit' },
    });
    expect(h.releaseSlot).toHaveBeenCalledTimes(1);
    for (const effect of [h.settlePrior, h.mintToken, h.assertAgent, h.createSession, h.reserve])
      expect(effect).not.toHaveBeenCalled();
  });

  it('lets the next start in once the hold is open, and also when the start fails', async () => {
    await post({});
    expect(h.releaseStart).toHaveBeenCalledTimes(1);
    expect(h.releaseStart.mock.invocationCallOrder[0]).toBeGreaterThan(h.reserve.mock.invocationCallOrder[0]);
    expect(h.releaseSlot).not.toHaveBeenCalled();

    h.reserve.mockRejectedValueOnce(new Error('hold failed'));
    await expect(post({})).rejects.toThrow('hold failed');
    expect(h.releaseStart).toHaveBeenCalledTimes(2);
    expect(h.releaseSlot).toHaveBeenCalledTimes(1);
  });

  it('refuses a full platform with 503 voice_capacity_reached before the provider, the notebook and the hold', async () => {
    h.admitCall.mockRejectedValue(voiceCapacityReachedError());
    await expect(post({})).rejects.toMatchObject({
      statusCode: 503,
      additionalInfo: { errorCode: 'voice_capacity_reached' },
    });
    expect(h.mintToken).not.toHaveBeenCalled();
    expect(h.assertAgent).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it('takes no slot for a caller refused for credits', async () => {
    await expect(post(undefined, 99)).rejects.toMatchObject({ statusCode: 422 });
    expect(h.admitCall).not.toHaveBeenCalled();
  });

  it("answers 404 for a malformed id and for someone else's notebook", async () => {
    await expect(post({ sessionId: 'nope' })).rejects.toMatchObject({ statusCode: 404 });
    h.findSession.mockResolvedValue(null);
    await expect(post()).rejects.toMatchObject({ statusCode: 404 });
  });

  it('answers 503 and reserves nothing when the agent is not fit for calls', async () => {
    h.assertAgent.mockRejectedValue(new RealtimeAgentNotReadyError('agent does not require authentication'));
    await expect(post()).rejects.toMatchObject({
      statusCode: 503,
      message: expect.not.stringContaining('authentication'),
    });
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.releaseSlot).toHaveBeenCalledTimes(1);
  });

  it('answers 503 voice_provider_unavailable, reserves nothing and frees the slot when the token cannot be minted', async () => {
    h.mintToken.mockRejectedValue(providerError('ElevenLabs conversation token fetch failed: 429 secret detail', 429));
    await expect(post()).rejects.toMatchObject({
      statusCode: 503,
      message: 'Voice is busy right now. Try again in a few minutes.',
      additionalInfo: { errorCode: 'voice_provider_unavailable' },
    });
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.releaseSlot).toHaveBeenCalledTimes(1);
    // ElevenLabs at capacity is routine at peak, not a fault.
    expect(logger.warn).toHaveBeenCalledWith(
      '[voice-realtime/sessions] provider call failed',
      expect.objectContaining({ providerBusy: true })
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs an unexpected provider failure at error', async () => {
    h.mintToken.mockRejectedValue(providerError('ElevenLabs conversation token fetch failed: 500', 500));
    await expect(post()).rejects.toMatchObject({ additionalInfo: { errorCode: 'voice_provider_unavailable' } });
    expect(logger.error).toHaveBeenCalledWith('[voice-realtime/sessions] provider call failed', expect.any(Object));
  });

  it('answers 409 and frees the slot when another call opened the hold first', async () => {
    h.reserve.mockResolvedValue(false);
    await expect(post()).rejects.toMatchObject({ statusCode: 409 });
    expect(h.releaseSlot).toHaveBeenCalledTimes(1);
  });
});
