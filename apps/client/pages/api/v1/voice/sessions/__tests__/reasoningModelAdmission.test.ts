// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  configs: [] as Array<Record<string, unknown>>,
  models: [] as Array<Record<string, unknown>>,
  successors: {} as Record<string, string>,
  effectiveKeys: vi.fn(async (_userId: string | null, _adapters: unknown) => ({ anthropic: 'test-key' })),
  signToken: vi.fn((_claims: Record<string, unknown>, _ttl: number) => 'signed'),
}));

// The admission and the free-tier rules run for real; only the stores and the catalog are stubbed.
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', async () => ({
  createModelAdmission: (await import('@bike4mind/server-utils/billing/modelAdmission')).createModelAdmission,
}));
vi.mock('@bike4mind/server-utils/billing/userLimitEvents', () => ({
  recordPaidPlanRefusal: vi.fn(),
  recordVoiceRefusal: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({ getUserEntitlements: async () => [] }));
vi.mock('@bike4mind/llm-adapters', () => ({
  buildApiKeyTable: (keys: unknown) => keys,
  getAvailableModels: async () => h.models,
}));
vi.mock('@bike4mind/llm-adapters/resolveDeprecatedModel', () => ({
  resolveSuccessorChain: (id: string) => h.successors[id] ?? id,
}));
vi.mock('@bike4mind/auth/apiKeyService', () => ({ getEffectiveLLMApiKeys: h.effectiveKeys }));
vi.mock('@bike4mind/database/models/auth/ApiKeyModel', () => ({ apiKeyRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: { findOne: async () => ({ settingValue: h.configs }) },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ organizationRepository: {} }));

const settingsReaders = vi.hoisted(() => ({
  getSettingsMap: async () => h.settings,
  getSettingsValue: (name: string, settings: Record<string, unknown>) => settings[name],
}));
vi.mock('@bike4mind/utils', () => settingsReaders);
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  ...settingsReaders,
}));

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: () => ({ post: (fn: unknown) => fn }),
}));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  agentRepository: { findDefaultVoiceAgent: async () => ({ type: 'voice', elevenLabsAgentId: 'agent-1' }) },
  cacheRepository: {},
  fabFileRepository: {},
  projectRepository: {},
  sessionRepository: { countActiveVoiceSessionsByUserId: async () => 0 },
  spendFreezeRepository: { findActiveForSubject: async () => null },
}));
vi.mock('@bike4mind/services', () => ({
  sessionService: { createSession: async () => ({ id: 'session-1', name: 'Voice' }) },
}));
vi.mock('@bike4mind/server-utils/billing/keySpendMeter', () => ({ keySpendMeterDb: {} }));
vi.mock('@bike4mind/services/billing/keyMonthlySpendCap', () => ({ assertKeyMonthlySpendWithinCap: async () => {} }));
vi.mock('@bike4mind/server-utils/billing/newAccountSpendCapWithAlert', () => ({
  newAccountSpendCapAdaptersWithAlert: {},
}));
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({ admitRequestCompletion: async () => {} }));
vi.mock('@bike4mind/voice', () => ({
  createElevenLabsConversationalTransport: () => ({
    estimateCost: () => ({ creditsToReserve: 1 }),
    createSession: async () => ({ clientBootstrap: {} }),
  }),
}));
vi.mock('@bike4mind/server-utils/voice/settleVoiceHold', () => ({
  reserveVoiceHold: async () => true,
  settlePriorVoiceHold: async () => {},
}));
vi.mock('@server/voice/voiceSessionToken', () => ({ signVoiceSessionToken: h.signToken }));
vi.mock('@server/voice/realtimeVoiceAgent', () => ({ assertVoiceAgentCallLengthCapped: async () => {} }));
vi.mock('@bike4mind/server-utils/voice/voicePlanUsage', () => ({ refuseFreeVoiceWhenPlanLow: async () => {} }));
vi.mock('@bike4mind/server-utils/voice/voiceDailyLimit', () => ({
  admitFreeVoiceCall: async () => ({ release: async () => {} }),
}));
vi.mock('@bike4mind/server-utils/voice/voiceCallCapacity', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/voice/voiceCallCapacity')>()),
  admitVoiceCall: async () => ({ slotId: 'slot-1', release: async () => {} }),
}));
vi.mock('@server/managers/sessionOrigin', () => ({ resolveSessionOrigin: () => ({ channel: 'api' }) }));

import { CONVERSATIONAL_VOICE_MODEL_ID } from '@bike4mind/common';
import handler from '../index';

const LISTED = 'listed-text-model';
const UNLISTED = 'unlisted-text-model';
const RESTRICTED = 'restricted-text-model';
const DISABLED = 'disabled-text-model';
const UNPRICED = 'unpriced-text-model';
const RETIRED = 'retired-text-model';
const IMAGE = 'image-model';

const PRICING = { 1_000_000: { input: 0.000001, output: 0.000002 } };
const PAID_PLAN = { statusCode: 403, additionalInfo: { errorCode: 'model_requires_subscription' } };

/** The error that refuses the call, or null when it starts. */
const refusal = (reasoningModelId: string): Promise<unknown> => {
  const req = {
    headers: {},
    validated: { reasoningModelId },
    user: { id: 'user-1', tags: [], currentCredits: 1000 },
    logger: { error: vi.fn(), warn: vi.fn() },
  };
  const res = { status: () => ({ json: vi.fn() }) };
  return (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res).then(
    () => null,
    (error: unknown) => error
  );
};

describe('POST /api/v1/voice/sessions - reasoning model admission for a free account', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.successors = {};
    h.configs = [{ id: RESTRICTED, enabled: true, allowedUserTags: ['beta'] }];
    h.models = [
      { id: LISTED, type: 'text', pricing: PRICING },
      { id: UNLISTED, type: 'text', pricing: PRICING },
      { id: RESTRICTED, type: 'text', pricing: PRICING },
      { id: DISABLED, type: 'text', pricing: PRICING, disabled: true },
      { id: UNPRICED, type: 'text', pricing: {} },
      { id: IMAGE, type: 'image', pricing: {} },
    ];
    h.settings = {
      voiceV2Enabled: true,
      elevenLabsServerApiKey: 'el-key',
      enforceCredits: false,
      freeTierModelGateEnabled: true,
      freeTierModelGateScope: 'media',
      freeTierAllowedModels: [LISTED, CONVERSATIONAL_VOICE_MODEL_ID],
    };
  });

  describe.each(['media', 'all'])('under the %s gate scope', scope => {
    beforeEach(() => {
      h.settings.freeTierModelGateScope = scope;
    });

    it('starts on a listed model', async () => {
      expect(await refusal(LISTED)).toBeNull();
    });

    it('refuses a model its configuration does not open to the caller', async () => {
      h.settings.freeTierAllowedModels = [LISTED, RESTRICTED, CONVERSATIONAL_VOICE_MODEL_ID];
      expect(await refusal(RESTRICTED)).toMatchObject({
        statusCode: 403,
        additionalInfo: { reason: 'model_not_accessible' },
      });
    });

    it('refuses an unlisted media model', async () => {
      expect(await refusal(IMAGE)).toMatchObject(PAID_PLAN);
    });

    it('refuses a disabled model, which every turn would refuse', async () => {
      h.settings.freeTierAllowedModels = [LISTED, DISABLED, CONVERSATIONAL_VOICE_MODEL_ID];
      expect(await refusal(DISABLED)).toMatchObject({ statusCode: 400 });
      expect(h.signToken).not.toHaveBeenCalled();
    });

    it('refuses an unpriced text model only while credits are enforced', async () => {
      h.settings.freeTierAllowedModels = [LISTED, UNPRICED, CONVERSATIONAL_VOICE_MODEL_ID];
      expect(await refusal(UNPRICED)).toBeNull();
      h.settings.enforceCredits = true;
      expect(await refusal(UNPRICED)).toMatchObject({ statusCode: 403 });
    });

    it('checks the successor that answers for a retired model, and signs the id the caller sent', async () => {
      h.models.push({ id: RETIRED, type: 'text', pricing: PRICING, disabled: true });
      h.successors = { [RETIRED]: LISTED };
      expect(await refusal(RETIRED)).toBeNull();
      expect(h.signToken.mock.calls[0][0]).toMatchObject({ reasoningModelId: RETIRED });
    });
  });

  it('starts on an unlisted text model while the gate covers media only', async () => {
    expect(await refusal(UNLISTED)).toBeNull();
  });

  it('refuses an unlisted text model while the gate covers all models', async () => {
    h.settings.freeTierModelGateScope = 'all';
    expect(await refusal(UNLISTED)).toMatchObject(PAID_PLAN);
  });

  it('refuses a text model outside a chat rule that names its own models', async () => {
    h.settings.freeTierFeatureAccess = { chat: { models: [LISTED] } };
    expect(await refusal(UNLISTED)).toMatchObject(PAID_PLAN);
  });

  it('refuses the call when the voice transport itself is not listed', async () => {
    h.settings.freeTierAllowedModels = [LISTED];
    expect(await refusal(LISTED)).toMatchObject(PAID_PLAN);
  });

  it('reads the catalog with the keys the turns use', async () => {
    await refusal(LISTED);
    expect(h.effectiveKeys).toHaveBeenCalledWith('user-1', expect.anything());
  });
});
