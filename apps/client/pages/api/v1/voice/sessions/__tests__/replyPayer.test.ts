// @vitest-environment node
/**
 * Starts a voice call and plays one turn with the token it signed, both through the real handlers, the real
 * token and the real payer lookup, to pin which account the model replies bill.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: { voiceV2Enabled: true, elevenLabsServerApiKey: 'el-key', enforceCredits: true } as Record<string, unknown>,
  findAccessibleOrg: vi.fn(),
  findOrg: vi.fn(),
  audit: vi.fn(),
  findFreeze: vi.fn(),
  admission: vi.fn(),
  chatLimit: vi.fn(),
  reserve: vi.fn(),
  transportCreate: vi.fn(),
  invoke: vi.fn(),
  process: vi.fn(),
}));

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: () => ({ post: (fn: unknown) => fn }),
}));
vi.mock('@server/middlewares/baseApi', () => {
  const chain: Record<string, unknown> = {};
  chain.use = () => chain;
  chain.post = (fn: unknown) => fn;
  return { baseApi: () => chain };
});
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { JWT_SECRET: 'test-secret' } }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: h.findOrg, shareable: { findAccessibleById: h.findAccessibleOrg } },
}));
vi.mock('@bike4mind/server-utils/utils/orgBillingAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/orgBillingAudit')>()),
  recordAdminNonMemberBilling: h.audit,
}));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  agentRepository: { findDefaultVoiceAgent: async () => ({ type: 'voice', elevenLabsAgentId: 'agent-1' }) },
  cacheRepository: {},
  fabFileRepository: {},
  projectRepository: {},
  questRepository: { findAllBySessionIdAndGreaterThanOrEqualToTimestamp: async () => [], markStopped: async () => {} },
  sessionRepository: { countActiveVoiceSessionsByUserId: async () => 0, recordVoiceActivity: async () => true },
  spendFreezeRepository: { findActiveForSubject: h.findFreeze },
  userRepository: { findById: async (id: string) => ({ id }) },
}));
vi.mock('@bike4mind/database/models/auth/ApiKeyModel', () => ({ apiKeyRepository: {} }));
vi.mock('@bike4mind/services', () => ({
  sessionService: { createSession: async () => ({ id: 'session-1', name: 'Voice' }) },
}));
vi.mock('@bike4mind/services/billing/keyMonthlySpendCap', () => ({ assertKeyMonthlySpendWithinCap: async () => {} }));
vi.mock('@bike4mind/services/llm', () => ({
  ChatCompletionInvoke: class {
    invoke = h.invoke;
  },
  ChatCompletionProcess: class {
    process = h.process;
  },
}));
vi.mock('@bike4mind/auth/apiKeyService', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/auth/apiKeyService')>()),
  getEffectiveLLMApiKeys: async () => ({}),
}));
vi.mock('@bike4mind/llm-adapters', () => ({
  buildApiKeyTable: () => ({}),
  getAvailableModels: async () => [{ id: 'claude-sonnet-4-6' }],
}));
vi.mock('@bike4mind/utils', () => ({
  getSettingsMap: async () => h.settings,
  getSettingsValue: (name: string, settings: Record<string, unknown>) => settings[name],
}));
vi.mock('@bike4mind/voice', () => ({
  createElevenLabsConversationalTransport: () => ({
    estimateCost: () => ({ creditsToReserve: 1 }),
    createSession: h.transportCreate,
  }),
  buildClientToolPassthrough: () => ({}),
  currentTurnUserMessage: () => 'hello there',
  diffAccumulated: () => '',
  extractSystemPrompt: () => '',
  emitInitialBuffer: () => {},
  openAiSseChunk: () => 'chunk',
  openAiSseDone: () => 'done',
  stripSpokenThinking: (text: string) => text,
  writeStaticCompletion: () => {},
}));
vi.mock('@bike4mind/server-utils/billing/keySpendMeter', () => ({ keySpendMeterDb: {} }));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({ createModelAdmission: h.admission }));
vi.mock('@bike4mind/server-utils/billing/newAccountSpendCapWithAlert', () => ({
  newAccountSpendCapAdaptersWithAlert: {},
}));
vi.mock('@bike4mind/server-utils/billing/userLimitEvents', () => ({ recordVoiceRefusal: async () => {} }));
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit')>()),
  checkFreeTierFeatureDailyLimit: h.chatLimit,
}));
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({ admitRequestCompletion: async () => {} }));
vi.mock('@bike4mind/server-utils/voice/settleVoiceHold', () => ({
  reserveVoiceHold: h.reserve,
  settlePriorVoiceHold: async () => {},
}));
vi.mock('@bike4mind/server-utils/voice/voicePlanUsage', () => ({ refuseFreeVoiceWhenPlanLow: async () => {} }));
vi.mock('@bike4mind/server-utils/voice/voiceDailyLimit', () => ({
  admitFreeVoiceCall: async () => ({ release: async () => {} }),
}));
vi.mock('@bike4mind/server-utils/voice/voiceCallCapacity', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/voice/voiceCallCapacity')>()),
  admitVoiceCall: async () => ({ slotId: 'slot-1', release: async () => {} }),
}));
vi.mock('@server/voice/realtimeVoiceAgent', () => ({ assertVoiceAgentCallLengthCapped: async () => {} }));
vi.mock('@server/managers/sessionOrigin', () => ({ resolveSessionOrigin: () => ({ channel: 'web' }) }));
vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  getDefaultChatCompletionOptions: () => ({ db: { users: {} } }),
  getSharedTokenizer: () => ({}),
}));
vi.mock('@bike4mind/server-utils/premium-generated/premiumLlmTools.generated', () => ({ premiumLlmTools: {} }));
vi.mock('@bike4mind/server-utils/generationJobs/wiring', () => ({
  getVideoJobDeps: () => ({}),
  getCreateVideoJobDeps: () => ({}),
}));
vi.mock('@bike4mind/server-utils/generationJobs/audioJobWiring', () => ({ buildAudioToolJobs: () => ({}) }));
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordFeatureUsed: async () => {} }));

import { ApiKeyScope, CreditHolderType } from '@bike4mind/common';
import startCall from '../index';
import playTurn from '../../../../voice/v2/llm-proxy/chat/completions';

const HOME = 'a'.repeat(24);
const OTHER = 'b'.repeat(24);

type Handler = (req: unknown, res: unknown) => Promise<void>;
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

/** Starts a call with the account named in the header and returns the token the provider replays. */
const start = async (account?: string, extra: Record<string, unknown> = {}): Promise<string> => {
  await (startCall as unknown as Handler)(
    {
      url: '/api/voice/v2/sessions',
      validated: {},
      headers: account === undefined ? {} : { 'x-billing-account': account },
      user: { id: 'member-1', organizationId: HOME, currentCredits: 100 },
      logger,
      ...extra,
    },
    { status: () => ({ json: vi.fn() }) }
  );
  return (h.transportCreate.mock.calls[0][0] as { sessionToken: string }).sessionToken;
};

/** The organization one turn on this token bills; undefined bills the member. */
const turnPayer = async (token: string): Promise<unknown> => {
  await (playTurn as unknown as Handler)(
    { body: { elevenlabs_extra_body: { b4m_session: token }, messages: [] }, logger },
    { setHeader: () => {}, write: () => true, end: () => {}, on: () => {}, writableEnded: false }
  );
  const invoked = h.invoke.mock.calls[0][0].body;
  const processed = h.process.mock.calls[0][0].body;
  expect(invoked.organizationId).toBe(processed.organizationId);
  expect(invoked.promptMeta.session.organizationId).toBe(processed.organizationId);
  return processed.organizationId;
};

const freezeOrg = (frozenId: string) =>
  h.findFreeze.mockImplementation(async ({ organizationId }: { organizationId: string | null }) =>
    organizationId === frozenId ? { scopeType: 'Organization', frozenAt: new Date(), reason: 'test' } : null
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.findAccessibleOrg.mockImplementation(async (_user: unknown, id: string) => ({ id }));
  h.findOrg.mockImplementation(async (id: string) => ({ id }));
  h.findFreeze.mockResolvedValue(null);
  h.admission.mockResolvedValue({ assert: async () => {}, admits: async () => true });
  h.chatLimit.mockResolvedValue(undefined);
  h.reserve.mockResolvedValue(true);
  h.transportCreate.mockResolvedValue({ clientBootstrap: {} });
  h.invoke.mockResolvedValue({ id: 'quest-1', replies: [], reply: '' });
  h.process.mockResolvedValue(undefined);
});

describe('voice call replies bill the account selected when the call starts', () => {
  it('bills the member, not their home organization, when Personal is selected', async () => {
    expect(await turnPayer(await start('personal'))).toBeUndefined();
  });

  it('bills the selected organization when it is not the home organization', async () => {
    expect(await turnPayer(await start(OTHER))).toBe(OTHER);
  });

  it('bills the home organization when the request names no account', async () => {
    expect(await turnPayer(await start())).toBe(HOME);
  });

  it.each([CreditHolderType.User, CreditHolderType.Organization])(
    'ignores the selection for an API key that bills the %s',
    async billingOwnerType => {
      const apiKeyInfo = { keyId: 'key-1', scopes: [ApiKeyScope.AI_GENERATE], billingOwnerType, organizationId: OTHER };
      expect(await turnPayer(await start('personal', { apiKeyInfo }))).toBe(HOME);
    }
  );

  it('refuses an organization the member does not belong to before anything is reserved', async () => {
    h.findAccessibleOrg.mockResolvedValue(null);
    await expect(start(OTHER)).rejects.toMatchObject({ statusCode: 403 });
    expect(h.transportCreate).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
  });

  it.each([
    ['personal', null],
    [OTHER, OTHER],
    [undefined, HOME],
  ])('checks the freeze, the chat model and the daily chat limit for account %s', async (account, payer) => {
    await start(account);
    expect(h.findFreeze.mock.calls[0][0]).toMatchObject({ organizationId: payer });
    expect(h.admission).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      false,
      expect.objectContaining({ feature: 'chat', organizationId: payer })
    );
    expect(h.chatLimit).toHaveBeenCalledWith(expect.objectContaining({ billingOrganizationId: payer }));
  });

  it('lets a member of a frozen organization call on Personal, and refuses the call on that organization', async () => {
    freezeOrg(HOME);
    await expect(start('personal')).resolves.toEqual(expect.any(String));
    await expect(start(HOME)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('keeps the call time on personal credits whatever is selected', async () => {
    await start(OTHER);
    expect(h.reserve).toHaveBeenCalledWith(expect.objectContaining({ userId: 'member-1', organizationId: null }));
  });
});
