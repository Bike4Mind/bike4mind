// @vitest-environment node
import { createModelAdmission } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createModelAdmission: vi.fn(async () => ({
    assert: vi.fn(async (_modelId: string) => {}),
    admits: vi.fn(async (_modelId: string) => true),
  })),
}));

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ApiKeyScope,
  CreditHolderType,
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  HTTPError,
  TooManyRequestsError,
  VOICE_FREE_DAILY_LIMIT_ERROR_CODE,
  VOICE_FREE_PAUSED_ERROR_CODE,
} from '@bike4mind/common';

const h = vi.hoisted(() => ({
  settings: { voiceV2Enabled: true, elevenLabsServerApiKey: 'el-key' } as Record<string, unknown>,
  signToken: vi.fn(),
  createSession: vi.fn(),
  trustSettings: vi.fn(),
  tokensSince: vi.fn(),
  findFreeze: vi.fn(),
  reserve: vi.fn(),
  findKeySpendState: vi.fn(),
  admitCall: vi.fn(),
  refuseFree: vi.fn(),
  admitDaily: vi.fn(),
  chatLimit: vi.fn(),
  releaseStart: vi.fn(),
  releaseSlot: vi.fn(),
  assertCallLength: vi.fn(),
  transportCreate: vi.fn(),
  findSession: vi.fn(),
  countActive: vi.fn().mockResolvedValue(0),
}));

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: () => ({ post: (fn: unknown) => fn }),
}));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  agentRepository: {
    findDefaultVoiceAgent: vi.fn().mockResolvedValue({ type: 'voice', elevenLabsAgentId: 'agent-1' }),
  },
  fabFileRepository: {},
  projectRepository: {},
  cacheRepository: { cache: true },
  sessionRepository: {
    countActiveVoiceSessionsByUserId: h.countActive,
    findByIdAndUserId: h.findSession,
  },
  usageEventRepository: { userTokensSince: h.tokensSince },
  spendFreezeRepository: { findActiveForSubject: h.findFreeze },
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/billing/UsageEventModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    usageEventRepository: root.usageEventRepository,
  };
});
vi.mock('@bike4mind/server-utils/billing/keySpendMeter', () => ({
  keySpendMeterDb: {
    userApiKeys: { findSpendState: h.findKeySpendState, incrementSpend: vi.fn().mockResolvedValue(undefined) },
    oauthGrants: {
      findSpendState: vi.fn().mockResolvedValue(null),
      findSpendStateById: vi.fn().mockResolvedValue(null),
      incrementMonthlySpend: vi.fn().mockResolvedValue(undefined),
      incrementMonthlySpendById: vi.fn().mockResolvedValue(undefined),
    },
  },
}));
vi.mock('@bike4mind/services', () => ({
  sessionService: { createSession: h.createSession },
}));
vi.mock('@bike4mind/services/userApiKeyService', () => ({ loadApiKeyTrustSettings: h.trustSettings }));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({ resolveApiKeyTrust: vi.fn() }));
vi.mock('@bike4mind/utils', () => ({
  // Only the settings a route names are read, so one it leaves out has no value here either.
  getSettingsMap: vi.fn(async (_db: unknown, { names }: { names: string[] }) =>
    Object.fromEntries(names.map(name => [name, h.settings[name]]))
  ),
  getSettingsValue: (name: string, settings: Record<string, unknown>) => settings[name],
}));
vi.mock('@bike4mind/llm-adapters', () => ({
  buildApiKeyTable: () => ({}),
  getAvailableModels: async () => [{ id: 'claude-sonnet-4-6' }],
}));
vi.mock('@bike4mind/auth/apiKeyService', () => ({ getEffectiveLLMApiKeys: async () => ({}) }));
vi.mock('@bike4mind/database/models/auth/ApiKeyModel', () => ({ apiKeyRepository: {} }));
vi.mock('@bike4mind/voice', () => ({
  createElevenLabsConversationalTransport: () => ({
    estimateCost: () => ({ creditsToReserve: 1 }),
    createSession: h.transportCreate,
  }),
}));
vi.mock('@bike4mind/server-utils/voice/settleVoiceHold', () => ({
  reserveVoiceHold: h.reserve,
  settlePriorVoiceHold: vi.fn(),
}));
vi.mock('@server/voice/voiceSessionToken', () => ({ signVoiceSessionToken: h.signToken }));
vi.mock('@server/voice/realtimeVoiceAgent', () => ({ assertVoiceAgentCallLengthCapped: h.assertCallLength }));
vi.mock('@bike4mind/server-utils/voice/voicePlanUsage', () => ({ refuseFreeVoiceWhenPlanLow: h.refuseFree }));
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit')>()),
  checkFreeTierFeatureDailyLimit: h.chatLimit,
}));
vi.mock('@bike4mind/server-utils/voice/voiceDailyLimit', () => ({ admitFreeVoiceCall: h.admitDaily }));
vi.mock('@bike4mind/server-utils/voice/voiceCallCapacity', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/voice/voiceCallCapacity')>()),
  admitVoiceCall: h.admitCall,
}));
vi.mock('@server/managers/sessionOrigin', () => ({ resolveSessionOrigin: () => ({ channel: 'api' }) }));

import handler from '../index';
import { voiceCapacityReachedError } from '@bike4mind/server-utils/voice/voiceCallCapacity';
// Provider errors carry the HTTP status (ElevenLabsRequestError / VoiceProviderHttpError).
const providerError = (message: string, status: number) => Object.assign(new Error(message), { status });

beforeEach(() => {
  h.admitCall.mockResolvedValue({ slotId: 'slot-1', release: h.releaseSlot });
  h.admitDaily.mockResolvedValue({ release: h.releaseStart });
  h.assertCallLength.mockResolvedValue(undefined);
  h.transportCreate.mockResolvedValue({ clientBootstrap: {} });
});

const run = (apiKeyInfo?: {
  keyId: string;
  scopes: ApiKeyScope[];
  ownerUntrusted?: boolean;
  billingOwnerType?: CreditHolderType;
  organizationId?: string;
}) => {
  const json = vi.fn();
  const req = {
    validated: {},
    headers: {},
    user: { id: 'owner-1', isAdmin: true, organizationId: 'home-org' },
    apiKeyInfo,
    logger: { error: vi.fn(), warn: vi.fn() },
  };
  return (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, {
    status: () => ({ json }),
  });
};

const CATALOG = [{ id: 'claude-sonnet-4-6' }];

const mintedClaims = () => h.signToken.mock.calls[0][0] as { adminRoleWithheld?: boolean };

describe('POST /api/v1/voice/sessions - admin role in the session token', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findKeySpendState.mockResolvedValue(null);
    h.signToken.mockReturnValue('signed');
    h.createSession.mockResolvedValue({ id: 'session-1', name: 'Voice' });
    h.trustSettings.mockResolvedValue({ gateEnabled: false });
    h.findFreeze.mockResolvedValue(null);
    h.reserve.mockResolvedValue(true);
  });

  it('refuses the voice transport even when the reasoning model would be admitted', async () => {
    const refusal = new Error('paid plan required');
    const assertAdmission = vi.fn(async (modelId: string) => {
      if (modelId === 'elevenlabs') throw refusal;
    });
    vi.mocked(createModelAdmission).mockResolvedValueOnce({ assert: assertAdmission, admits: async () => true });
    await expect(run()).rejects.toBe(refusal);
    expect(assertAdmission).toHaveBeenCalledWith('elevenlabs');
    expect(createModelAdmission).toHaveBeenCalledWith(expect.objectContaining({ id: 'owner-1' }), CATALOG, false, {
      feature: 'voiceConversation',
      viaApiKey: false,
    });
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.signToken).not.toHaveBeenCalled();
  });

  it('judges the transport under the voice rule and the reasoning model under the chat rule, for a key too', async () => {
    const assertTransport = vi.fn(async () => {});
    const assertReasoning = vi.fn(async () => {});
    vi.mocked(createModelAdmission)
      .mockResolvedValueOnce({ assert: assertTransport, admits: async () => true })
      .mockResolvedValueOnce({ assert: assertReasoning, admits: async () => true });
    await run({ keyId: 'key-1', scopes: [ApiKeyScope.AI_GENERATE] });
    expect(createModelAdmission).toHaveBeenCalledWith(expect.objectContaining({ id: 'owner-1' }), CATALOG, false, {
      feature: 'voiceConversation',
      viaApiKey: true,
    });
    expect(createModelAdmission).toHaveBeenCalledWith(expect.objectContaining({ id: 'owner-1' }), CATALOG, false, {
      feature: 'chat',
      viaApiKey: true,
      organizationId: 'home-org',
    });
    expect(assertTransport.mock.calls).toEqual([['elevenlabs']]);
    expect(assertReasoning.mock.calls).toEqual([['claude-sonnet-4-6']]);
  });

  it.each([false, true])('signs trusted file-input admission %s for a key', async allowed => {
    await run({ keyId: 'key-1', scopes: [ApiKeyScope.AI_GENERATE, ...(allowed ? [ApiKeyScope.READ_FILES] : [])] });
    expect(h.signToken.mock.calls[0][0]).toEqual(expect.objectContaining({ fileInputsAllowed: allowed }));
  });

  it('admits file inputs for a signed-in voice session', async () => {
    await run();
    expect(h.signToken.mock.calls[0][0]).toEqual(expect.objectContaining({ fileInputsAllowed: true }));
  });

  it('signs the all public-lake scope for a key and none for a browser session', async () => {
    await run({ keyId: 'key-1', scopes: [ApiKeyScope.AI_GENERATE] });
    expect(h.signToken.mock.calls[0][0]).toMatchObject({ publicLakeScope: 'all' });
    h.signToken.mockClear();
    await run();
    expect(h.signToken.mock.calls[0][0]).not.toHaveProperty('publicLakeScope');
  });

  it('marks the role withheld for a key without the admin scope', async () => {
    await run({ keyId: 'key-1', scopes: [ApiKeyScope.AI_GENERATE] });
    expect(mintedClaims().adminRoleWithheld).toBe(true);
  });

  it('leaves the claim off for a key holding the admin scope', async () => {
    await run({ keyId: 'key-1', scopes: [ApiKeyScope.AI_GENERATE, ApiKeyScope.ADMIN] });
    expect(mintedClaims().adminRoleWithheld).toBeUndefined();
  });

  it('leaves the claim off for a signed-in session', async () => {
    await run();
    expect(mintedClaims().adminRoleWithheld).toBeUndefined();
  });
});

describe('POST /api/v1/voice/sessions - untrusted API key owner quota', () => {
  const untrustedKey = { keyId: 'key-1', scopes: [ApiKeyScope.AI_GENERATE], ownerUntrusted: true };

  beforeEach(() => {
    vi.clearAllMocks();
    h.signToken.mockReturnValue('signed');
    h.createSession.mockResolvedValue({ id: 'session-1', name: 'Voice' });
    h.trustSettings.mockResolvedValue({ gateEnabled: true, untrustedTokensPerMinute: 1000, untrustedMaxConcurrent: 2 });
    h.findKeySpendState.mockResolvedValue(null);
  });

  it('refuses an untrusted owner over the token window before opening a session or signing a token', async () => {
    h.tokensSince.mockResolvedValue({ tokens: 1000, oldestAt: new Date(Date.now() - 30_000) });
    const refusal = await run(untrustedKey).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(TooManyRequestsError);
    expect(refusal).toMatchObject({
      statusCode: 429,
      additionalInfo: { errorCode: 'token_rate_limit_exceeded', retryAfter: 30 },
    });
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.signToken).not.toHaveBeenCalled();
  });

  it('admits an untrusted owner under the token window', async () => {
    h.tokensSince.mockResolvedValue({ tokens: 999 });
    await run(untrustedKey);
    expect(h.tokensSince).toHaveBeenCalledWith('owner-1', expect.any(Date));
    expect(h.signToken).toHaveBeenCalledOnce();
  });

  it('does not check a signed-in session', async () => {
    await run();
    expect(h.trustSettings).not.toHaveBeenCalled();
    expect(h.tokensSince).not.toHaveBeenCalled();
    expect(h.signToken).toHaveBeenCalledOnce();
  });
});

describe('POST /api/v1/voice/sessions - spend freeze', () => {
  const frozen = { scopeType: 'User', frozenAt: new Date('2026-01-01T00:00:00Z'), reason: 'test freeze' };
  const key = { keyId: 'key-1', scopes: [ApiKeyScope.AI_GENERATE] };

  beforeEach(() => {
    vi.clearAllMocks();
    h.signToken.mockReturnValue('signed');
    h.createSession.mockResolvedValue({ id: 'session-1', name: 'Voice' });
    h.trustSettings.mockResolvedValue({ gateEnabled: false });
    h.findFreeze.mockResolvedValue(null);
    h.reserve.mockResolvedValue(true);
    h.findKeySpendState.mockResolvedValue(null);
  });

  it('refuses a frozen caller with 403 spend_frozen before the model admission, a session or a token', async () => {
    h.findFreeze.mockResolvedValue(frozen);
    const refusal = await run(key).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ statusCode: 403, additionalInfo: { errorCode: 'spend_frozen' } });
    expect(h.findFreeze).toHaveBeenCalledWith({ userId: 'owner-1', organizationId: 'home-org', apiKeyId: 'key-1' });
    expect(createModelAdmission).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.signToken).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it('does not put the freeze reason in the refusal', async () => {
    h.findFreeze.mockResolvedValue(frozen);
    const refusal = await run(key).catch((e: unknown) => e);
    expect(JSON.stringify(refusal)).not.toContain('test freeze');
  });

  it('lets a freeze read error propagate', async () => {
    h.findFreeze.mockRejectedValue(new Error('db down'));
    await expect(run(key)).rejects.toThrow('db down');
    expect(h.signToken).not.toHaveBeenCalled();
  });

  it('checks the key and its user for an org-billed key, and mints the billing owner type', async () => {
    await run({ ...key, billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' });
    expect(h.findFreeze).toHaveBeenCalledWith({ userId: 'owner-1', organizationId: 'key-org', apiKeyId: 'key-1' });
    expect(h.signToken.mock.calls[0][0]).toMatchObject({ apiKeyBillingOwnerType: CreditHolderType.Organization });
    expect(h.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ apiKeyBillingOwnerType: CreditHolderType.Organization, apiKeyId: 'key-1' })
    );
  });

  it('leaves the claim off when the key carries no billing owner type', async () => {
    await run(key);
    expect(h.signToken.mock.calls[0][0]).not.toHaveProperty('apiKeyBillingOwnerType');
  });

  it('refuses a caller naming no account whose home organization is frozen, since the proxy bills that org', async () => {
    h.findFreeze.mockImplementation(async (subject: { organizationId: string | null }) =>
      subject.organizationId === 'home-org' ? { ...frozen, scopeType: 'Organization' } : null
    );
    const refusal = await run(key).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ statusCode: 403, additionalInfo: { errorCode: 'spend_frozen' } });
    expect(h.findFreeze).toHaveBeenCalledWith({ userId: 'owner-1', organizationId: 'home-org', apiKeyId: 'key-1' });
    expect(h.signToken).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it('refuses 403 spend_frozen for an org-billed key whose org is frozen', async () => {
    h.findFreeze.mockImplementation(async (subject: { organizationId: string | null }) =>
      subject.organizationId === 'key-org' ? { ...frozen, scopeType: 'Organization' } : null
    );
    const refusal = await run({
      ...key,
      billingOwnerType: CreditHolderType.Organization,
      organizationId: 'key-org',
    }).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ statusCode: 403, additionalInfo: { errorCode: 'spend_frozen' } });
    expect(h.findFreeze).toHaveBeenCalledWith({ userId: 'owner-1', organizationId: 'key-org', apiKeyId: 'key-1' });
    expect(h.signToken).not.toHaveBeenCalled();
  });

  // The proxy turn checks the org it reserves against, so the token carries no separate freeze org.
  it('reserves the voice-minutes hold against the key org and mints no freeze org claim', async () => {
    await run({ ...key, billingOwnerType: CreditHolderType.Organization, organizationId: 'key-org' });
    expect(h.signToken.mock.calls[0][0]).not.toHaveProperty('billingOrganizationId');
    expect(h.reserve).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'key-org' }));
  });
});

describe('POST /api/v1/voice/sessions - monthly key spend cap', () => {
  const key = { keyId: 'key-1', scopes: [ApiKeyScope.AI_GENERATE] };
  const period = new Date().toISOString().slice(0, 7);

  beforeEach(() => {
    vi.clearAllMocks();
    h.signToken.mockReturnValue('signed');
    h.createSession.mockResolvedValue({ id: 'session-1', name: 'Voice' });
    h.trustSettings.mockResolvedValue({ gateEnabled: false });
    h.findFreeze.mockResolvedValue(null);
    h.reserve.mockResolvedValue(true);
    h.findKeySpendState.mockResolvedValue(null);
  });

  it('refuses a key at its cap with 422 spend_cap_exceeded before the hold, a session or a token', async () => {
    h.findKeySpendState.mockResolvedValue({
      userId: 'owner-1',
      name: 'k',
      monthlySpendCap: 100,
      monthSpend: { period, credits: 100 },
    });

    await expect(run(key)).rejects.toMatchObject({
      statusCode: 422,
      additionalInfo: { errorCode: 'spend_cap_exceeded' },
    });

    expect(h.findKeySpendState).toHaveBeenCalledWith('key-1');
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.signToken).not.toHaveBeenCalled();
  });

  it('admits a key under its cap', async () => {
    h.findKeySpendState.mockResolvedValue({
      userId: 'owner-1',
      name: 'k',
      monthlySpendCap: 100,
      monthSpend: { period, credits: 99 },
    });

    await run(key);

    expect(h.signToken).toHaveBeenCalledOnce();
  });

  it('does not look up a key for a signed-in session', async () => {
    await run();

    expect(h.findKeySpendState).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/voice/sessions - platform call cap', () => {
  const SESSION_ID = '0123456789abcdef01234567';
  let logger = { error: vi.fn(), warn: vi.fn() };
  const start = (validated: Record<string, unknown> = {}, currentCredits = 1000) => {
    logger = { error: vi.fn(), warn: vi.fn() };
    return (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(
      { validated, headers: {}, user: { id: 'owner-1', organizationId: 'home-org', currentCredits }, logger },
      { status: () => ({ json: vi.fn() }) }
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    h.settings.freeTierDailyVoiceMinutes = 10;
    delete h.settings.enforceCredits;
    delete h.settings.freeTierFeatureAccess;
    h.countActive.mockReset().mockResolvedValue(0);
    h.admitCall.mockResolvedValue({ slotId: 'slot-1', release: h.releaseSlot });
    h.admitDaily.mockResolvedValue({ release: h.releaseStart });
    h.assertCallLength.mockResolvedValue(undefined);
    h.transportCreate.mockResolvedValue({ clientBootstrap: {} });
    h.findKeySpendState.mockResolvedValue(null);
    h.signToken.mockReturnValue('signed');
    h.createSession.mockResolvedValue({ id: 'session-1', name: 'Voice' });
    h.findFreeze.mockResolvedValue(null);
    h.reserve.mockResolvedValue(true);
  });

  it('takes a slot before the notebook, stores it on the hold, and keeps it for the call', async () => {
    await start();
    expect(h.admitCall).toHaveBeenCalledWith(
      expect.objectContaining({
        limits: { maxConcurrentCalls: 10, freeMaxConcurrentCalls: 8 },
        route: 'v2',
        store: { cache: true },
      })
    );
    expect(h.reserve).toHaveBeenCalledWith(expect.objectContaining({ callSlotId: 'slot-1' }));
    expect(h.releaseSlot).not.toHaveBeenCalled();
  });

  it('checks the free-tier pause for the caller before the platform call cap', async () => {
    await start();
    expect(h.refuseFree).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: 'owner-1' }), route: 'v2' })
    );
    expect(h.refuseFree.mock.invocationCallOrder[0]).toBeLessThan(h.admitCall.mock.invocationCallOrder[0]);
  });

  it('refuses a paused free account with 403 voice_free_paused before a slot, the provider, a notebook or a hold', async () => {
    h.refuseFree.mockRejectedValueOnce(
      new HTTPError(403, 'Voice is paused for free accounts', { errorCode: VOICE_FREE_PAUSED_ERROR_CODE })
    );
    await expect(start()).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: 'voice_free_paused' },
    });
    expect(h.admitCall).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.transportCreate).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it('refuses a new call with 429 daily_free_limit_reached once the chat allowance is used up, before a slot', async () => {
    h.chatLimit.mockRejectedValueOnce(
      new TooManyRequestsError('chat limit', { errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE, retryAfter: 90 })
    );
    await expect(start()).rejects.toMatchObject({
      statusCode: 429,
      message: expect.stringContaining('chat allowance'),
      additionalInfo: { errorCode: 'daily_free_limit_reached', retryAfter: 90 },
    });
    expect(h.chatLimit).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({ id: 'owner-1' }),
        feature: 'chat',
        billingOrganizationId: 'home-org',
      })
    );
    for (const effect of [h.admitCall, h.admitDaily, h.createSession, h.transportCreate, h.reserve])
      expect(effect).not.toHaveBeenCalled();
  });

  it.each([
    [{ dailyLimit: 30, maxConcurrent: 4 }, 30, 4],
    [{ dailyLimit: 0, maxConcurrent: 0 }, 0, 0],
  ])('holds free callers to the limits of the voice rule %j', async (voiceConversation, limitMinutes, freeMax) => {
    h.settings.freeTierFeatureAccess = { voiceConversation };
    await start();
    expect(h.admitDaily).toHaveBeenCalledWith(expect.objectContaining({ limitMinutes }));
    expect(h.admitCall).toHaveBeenCalledWith(
      expect.objectContaining({ limits: { maxConcurrentCalls: 10, freeMaxConcurrentCalls: freeMax } })
    );
  });

  it('checks the daily voice limit with the slot taken, before the provider', async () => {
    await start();
    expect(h.admitDaily).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({ id: 'owner-1' }),
        limitMinutes: 10,
        enforceCredits: false,
        store: { cache: true },
        route: 'v2',
      })
    );
    expect(h.admitDaily.mock.invocationCallOrder[0]).toBeGreaterThan(h.admitCall.mock.invocationCallOrder[0]);
    expect(h.admitDaily.mock.invocationCallOrder[0]).toBeLessThan(h.assertCallLength.mock.invocationCallOrder[0]);
  });

  it('refuses with 429 voice_free_daily_limit, frees the slot, and calls no provider and opens no notebook or hold', async () => {
    h.admitDaily.mockRejectedValueOnce(
      new TooManyRequestsError('limit', { errorCode: VOICE_FREE_DAILY_LIMIT_ERROR_CODE })
    );
    await expect(start()).rejects.toMatchObject({
      statusCode: 429,
      additionalInfo: { errorCode: 'voice_free_daily_limit' },
    });
    expect(h.releaseSlot).toHaveBeenCalledTimes(1);
    for (const effect of [h.assertCallLength, h.createSession, h.transportCreate, h.reserve])
      expect(effect).not.toHaveBeenCalled();
  });

  it('lets the next start in once the hold is open, and also when the start fails', async () => {
    await start();
    expect(h.releaseStart).toHaveBeenCalledTimes(1);
    expect(h.releaseStart.mock.invocationCallOrder[0]).toBeGreaterThan(h.reserve.mock.invocationCallOrder[0]);
    expect(h.releaseSlot).not.toHaveBeenCalled();

    h.reserve.mockRejectedValueOnce(new Error('hold failed'));
    await expect(start()).rejects.toThrow('hold failed');
    expect(h.releaseStart).toHaveBeenCalledTimes(2);
    expect(h.releaseSlot).toHaveBeenCalledTimes(1);
  });

  it('passes the credit enforcement setting to the daily limit, and refuses with it on', async () => {
    h.settings.enforceCredits = true;
    h.admitDaily.mockImplementation(async ({ enforceCredits }: { enforceCredits: boolean }) => {
      if (enforceCredits) throw new TooManyRequestsError('limit', { errorCode: VOICE_FREE_DAILY_LIMIT_ERROR_CODE });
      return { release: h.releaseStart };
    });
    await expect(start()).rejects.toMatchObject({
      statusCode: 429,
      additionalInfo: { errorCode: 'voice_free_daily_limit' },
    });
    expect(h.releaseSlot).toHaveBeenCalledTimes(1);
  });

  it('refuses a full platform with 503 voice_capacity_reached before a notebook, the provider or a hold', async () => {
    h.admitCall.mockRejectedValue(voiceCapacityReachedError());
    await expect(start()).rejects.toMatchObject({
      statusCode: 503,
      additionalInfo: { errorCode: 'voice_capacity_reached' },
    });
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.transportCreate).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it('admits a reconnect of an open call without taking another slot or checking the free-tier limits', async () => {
    h.settings.enforceCredits = true;
    h.countActive.mockResolvedValue(2);
    h.findSession.mockResolvedValue({
      id: SESSION_ID,
      voiceReservedCredits: 100,
      voiceSessionStartedAt: new Date(),
    });
    h.admitCall.mockRejectedValue(voiceCapacityReachedError());
    await start({ sessionId: SESSION_ID, isReconnect: true }, 0);
    // A call already running is never paused mid-call.
    expect(h.refuseFree).not.toHaveBeenCalled();
    expect(h.admitDaily).not.toHaveBeenCalled();
    expect(h.admitCall).not.toHaveBeenCalled();
    expect(h.transportCreate).toHaveBeenCalledOnce();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it('refuses to return a reconnect when its original hold ended during setup', async () => {
    h.findSession
      .mockResolvedValueOnce({
        id: SESSION_ID,
        voiceReservedCredits: 100,
        voiceSessionStartedAt: new Date(),
      })
      .mockResolvedValueOnce({ id: SESSION_ID, voiceSessionStartedAt: null });

    await expect(start({ sessionId: SESSION_ID, isReconnect: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.releaseSlot).not.toHaveBeenCalled();
  });

  it('answers 503 voice_provider_unavailable and frees the slot when ElevenLabs refuses the call', async () => {
    h.transportCreate.mockRejectedValue(providerError('ElevenLabs signed-url fetch failed: 429', 429));
    await expect(start()).rejects.toMatchObject({
      statusCode: 503,
      additionalInfo: { errorCode: 'voice_provider_unavailable' },
    });
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.releaseSlot).toHaveBeenCalledOnce();
    // ElevenLabs at capacity is routine at peak, not a fault.
    expect(logger.warn).toHaveBeenCalledWith(
      '[voice-v2/sessions] transport.createSession failed',
      expect.objectContaining({ providerBusy: true })
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs an unexpected provider failure at error', async () => {
    h.transportCreate.mockRejectedValue(providerError('ElevenLabs signed-url fetch failed: 500', 500));
    await expect(start()).rejects.toMatchObject({ additionalInfo: { errorCode: 'voice_provider_unavailable' } });
    expect(logger.error).toHaveBeenCalledWith('[voice-v2/sessions] transport.createSession failed', expect.any(Object));
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('refuses with 503 voice_provider_unavailable when the agent lets a call outlast its hold', async () => {
    h.assertCallLength.mockRejectedValue(new Error('agent allows conversations of unlimited seconds'));
    await expect(start()).rejects.toMatchObject({
      statusCode: 503,
      additionalInfo: { errorCode: 'voice_provider_unavailable' },
    });
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.transportCreate).not.toHaveBeenCalled();
    expect(h.releaseSlot).toHaveBeenCalledOnce();
  });
});
