// @vitest-environment node
/**
 * Integration test for POST /api/ai/llm scope enforcement.
 *
 * Drives the real next-connect chain `baseApi` assembles (see
 * generate-image.integration.test.ts for the rationale) to prove the
 * `baseApi({ requiredScopes: [AI_CHAT] })` wiring reaches `apiKeyAuth`: a key lacking
 * `ai:chat` is rejected 403 before the handler runs, so no billed chat completion is
 * dispatched. A key holding it, and JWT/browser callers, pass through.
 *
 * The route's mint catalogue entry (`apiKeyScopes.ts`, AI_CHAT) advertises this gate to
 * anyone creating a key, so losing `requiredScopes` again would put that prose back ahead
 * of the code - this suite is what fails if it goes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const {
  mockAdmitCheapLaneTurn,
  mockCheckFeatureDailyLimit,
  mockCheckFreeTierDailySpendCap,
  mockFindActiveFreeze,
  mockValidate,
  mockUserFindById,
  mockUserUpdate,
  mockApiKeyRateLimit,
  mockTryIncrement,
  mockGetOrCreateSession,
  mockInvoke,
  mockWillInjectAuthoredPrompt,
  mockLoadIdentityPrompts,
  mockOrgFindAccessibleById,
  mockOrgFindById,
  mockFindMembershipOrgIds,
  mockResolveUserRateLimitPerMin,
} = vi.hoisted(() => ({
  mockAdmitCheapLaneTurn: vi.fn().mockResolvedValue({ turn: undefined, inLane: false, capped: false }),
  mockCheckFeatureDailyLimit: vi.fn().mockResolvedValue(undefined),
  mockCheckFreeTierDailySpendCap: vi.fn().mockResolvedValue(undefined),
  mockFindActiveFreeze: vi.fn(),
  mockValidate: vi.fn(),
  mockUserFindById: vi.fn(),
  mockUserUpdate: vi.fn(),
  mockApiKeyRateLimit: vi.fn(),
  mockTryIncrement: vi.fn(),
  mockGetOrCreateSession: vi.fn(),
  mockInvoke: vi.fn(),
  mockWillInjectAuthoredPrompt: vi.fn(),
  mockLoadIdentityPrompts: vi.fn(),
  mockOrgFindAccessibleById: vi.fn(),
  mockOrgFindById: vi.fn(),
  mockFindMembershipOrgIds: vi.fn(),
  mockResolveUserRateLimitPerMin: vi.fn(),
}));

const RATE_LIMIT_HEADERS = {
  'X-RateLimit-Limit-Minute': '60',
  'X-RateLimit-Remaining-Minute': '59',
  'X-RateLimit-Reset-Minute': '0',
  'X-RateLimit-Limit-Day': '1000',
  'X-RateLimit-Remaining-Day': '999',
  'X-RateLimit-Reset-Day': '0',
};

vi.mock('@bike4mind/server-utils/billing/cheapLane', () => ({
  admitCheapLaneTurn: (...args: unknown[]) => mockAdmitCheapLaneTurn(...args),
}));
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', () => ({
  checkFreeTierFeatureDailyLimit: (...args: unknown[]) => mockCheckFeatureDailyLimit(...args),
}));
vi.mock('@bike4mind/server-utils/billing/freeTierDailyCapGate', () => ({
  checkFreeTierDailySpendCap: (...args: unknown[]) => mockCheckFreeTierDailySpendCap(...args),
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  // Keep the real (pure) extractApiKeyFromHeaders - apiKeyAuth imports it; only
  // checkApiKeyRateLimit is stubbed.
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockApiKeyRateLimit(...a),
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({
  resolveUserRateLimitPerMin: (...a: unknown[]) => mockResolveUserRateLimitPerMin(...a),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));

vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));

vi.mock('@bike4mind/services/llm/ChatCompletionInvoke', async orig => {
  const actual = await orig<Record<string, unknown>>();
  class MockChatCompletionInvoke {
    prefetchedSession = undefined;
    prefetchedOrganization = undefined;
    invoke = (...a: unknown[]) => mockInvoke(...a);
  }
  return {
    ...actual,
    ChatCompletionInvoke: MockChatCompletionInvoke,
  };
});

vi.mock('@bike4mind/utils/queue', () => ({ SQSService: class {} }));

vi.mock('@bike4mind/database/models/billing/SpendFreezeModel', () => ({
  spendFreezeRepository: { findActiveForSubject: (...a: unknown[]) => mockFindActiveFreeze(...a) },
}));
// connectDB must not hit Mongo; User.findById backs apiKeyAuth's user lookup, and
// cacheRepository backs the route's own in-memory rateLimit middleware.
vi.mock('@bike4mind/database/connect', () => ({
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockUserFindById(...a) }),
    userRepository: {
      ...(actual.userRepository as object),
      update: (...a: unknown[]) => mockUserUpdate(...a),
    },
  };
});
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    cacheRepository: {
      ...(actual.cacheRepository as object),
      tryIncrementWithinLimitFixedWindow: (...a: unknown[]) => mockTryIncrement(...a),
    },
  };
});
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    organizationRepository: {
      ...(actual.organizationRepository as object),
      // The org-billed key path reads the key's org via organizationRepository.findById.
      findById: (...a: unknown[]) => mockOrgFindById(...a),
      findMembershipOrgIds: (...a: unknown[]) => mockFindMembershipOrgIds(...a),
      shareable: {
        ...((actual.organizationRepository as { shareable?: object })?.shareable ?? {}),
        findAccessibleById: (...a: unknown[]) => mockOrgFindAccessibleById(...a),
      },
    },
  };
});

const SPACE_REACH = { spaceIds: ['space-1'], organizationIds: [] as string[] };
vi.mock('@bike4mind/server-utils/auth/spaceReach', async () => {
  const { attachSpaceReach } = await import('@bike4mind/common');
  return { withSpaceReach: async <T extends object>(user: T) => attachSpaceReach(user, SPACE_REACH) };
});

vi.mock('@bike4mind/server-utils/managers/sessionManager', () => ({
  getOrCreateSession: (...a: unknown[]) => mockGetOrCreateSession(...a),
}));

vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  getDefaultChatCompletionOptions: () => ({}),
  getSharedTokenizer: () => ({}),
}));

vi.mock('@bike4mind/server-utils/utils/sessionSystemPromptResolver', () => ({
  sessionWillInjectAuthoredPrompt: (...a: unknown[]) => mockWillInjectAuthoredPrompt(...a),
}));

vi.mock('@bike4mind/server-utils/utils/systemPrompts/loader', () => ({
  loadBaseIdentitySystemPromptMessages: (...a: unknown[]) => mockLoadIdentityPrompts(...a),
}));

// Never reached: the real invokeLambda callback is owned by the mocked
// ChatCompletionInvoke. Stubbed so the module's transitive AWS edges stay out of the test.
vi.mock('@server/utils/dispatchQuest', () => ({ dispatchQuest: vi.fn().mockResolvedValue(undefined) }));

const JWT_USER = { id: 'jwt-user', _id: 'jwt-user', isBanned: false, disputePending: false };
vi.mock('@server/auth/auth', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    // any: node-mocks-http req/res aren't structurally the Express types this seam is typed for.
    auth: (req: any, _res: any, next: any) => {
      if (!req.user) req.user = JWT_USER;
      next();
    },
  };
});

const { mockAdmitRequestCompletion, mockQuotaRelease } = vi.hoisted(() => {
  const mockQuotaRelease = vi.fn(async () => {});
  return {
    mockQuotaRelease,
    mockAdmitRequestCompletion: vi.fn(async (..._a: unknown[]) => ({ release: mockQuotaRelease })),
  };
});
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  admitRequestCompletion: (...a: unknown[]) => mockAdmitRequestCompletion(...a),
}));

import handler from '../llm';
import { FILE_READ_TOOL_NAMES, ApiKeyScope, CreditHolderType, TooManyRequestsError } from '@bike4mind/common';

const VALID_KEY = 'sk-test-valid-key';
const OWN_ORG = '650000000000000000000abc';
const FOREIGN_ORG = '650000000000000000000def';

function fire({
  apiKey = VALID_KEY as string | null,
  body,
  headers,
}: { apiKey?: string | null; body?: Record<string, unknown>; headers?: Record<string, string> } = {}) {
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: '/api/ai/llm',
      body: {
        sessionId: 'sess-1',
        message: 'Hello there',
        historyCount: 10,
        fabFileIds: [],
        params: { model: 'gpt-4o' },
        ...body,
      },
      headers: { ...(apiKey ? { 'x-api-key': apiKey } : {}), ...headers },
    },
    { eventEmitter: EventEmitter }
  );
  // any: node-mocks-http mocks aren't structurally the Express Request/Response types.
  return { req: req as any, res: res as any };
}

function validateWithScopes(scopes: ApiKeyScope[] | string[]) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: 'user-1',
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
}

describe('POST /api/ai/llm (integration - ai:chat scope enforcement)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindActiveFreeze.mockResolvedValue(null);
    mockUserFindById.mockResolvedValue({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false });
    mockApiKeyRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockTryIncrement.mockResolvedValue({ success: true, expiresAt: new Date(Date.now() + 60_000) });
    mockResolveUserRateLimitPerMin.mockResolvedValue(10);
    mockUserUpdate.mockResolvedValue(undefined);
    mockWillInjectAuthoredPrompt.mockResolvedValue(false);
    mockLoadIdentityPrompts.mockResolvedValue([]);
    mockGetOrCreateSession.mockResolvedValue({
      sessionId: 'sess-1',
      asyncPromises: [],
      session: { id: 'sess-1', name: 'Test Session' },
    });
    mockInvoke.mockResolvedValue({ id: 'quest-1', status: 'pending' });
  });

  it('sets the daily credit headers from the cap gate on an accepted turn', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockCheckFreeTierDailySpendCap.mockResolvedValueOnce({
      limitCredits: 2500,
      remainingCredits: 640,
      resetAt: new Date('2026-11-25T00:00:00.000Z'),
    });
    const { req, res } = fire();
    await handler(req, res);
    expect(res.getHeader('X-Daily-Credits-Limit')).toBe(2500);
    expect(res.getHeader('X-Daily-Credits-Remaining')).toBe(640);
    expect(res.getHeader('X-Daily-Credits-Reset')).toBe(Date.parse('2026-11-25T00:00:00.000Z') / 1000);
  });

  it('returns the daily cap response before creating a session or dispatching a quest', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockCheckFreeTierDailySpendCap.mockRejectedValueOnce(
      new TooManyRequestsError('Daily free-tier credit limit reached. Try again tomorrow.', {
        errorCode: 'daily_free_limit_reached',
        retryAfter: 3600,
      })
    );
    const { req, res } = fire({ body: { sessionId: undefined, sessionName: 'New notebook' } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getJSONData()).toMatchObject({ errorCode: 'daily_free_limit_reached' });
    expect(res.getHeader('Retry-After')).toBe('3600');
    expect(mockCheckFreeTierDailySpendCap).toHaveBeenCalledWith(
      expect.objectContaining({ user: req.user, req, billingOrganizationId: null })
    );
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockUserUpdate).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('gives the overall cap and the chat limit the same lane turn, and refuses at the chat limit', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const turn = { model: 'fixture-cheap', webSession: true, laneModels: ['fixture-cheap'] };
    mockAdmitCheapLaneTurn.mockResolvedValueOnce({ turn, inLane: true, capped: true });
    mockCheckFeatureDailyLimit.mockRejectedValueOnce(
      new TooManyRequestsError('Daily free-tier chat limit reached. It resets at 00:00 UTC.', {
        errorCode: 'daily_free_limit_reached',
      })
    );
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(429);
    expect(mockCheckFreeTierDailySpendCap).toHaveBeenLastCalledWith(expect.objectContaining({ cheapLane: turn }));
    expect(mockCheckFeatureDailyLimit).toHaveBeenLastCalledWith(
      expect.objectContaining({ feature: 'chat', cheapLane: turn })
    );
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('gives a user without AI access their access error, not spend_frozen', async () => {
    mockFindActiveFreeze.mockResolvedValue({ scopeType: 'User', frozenAt: new Date('2026-11-01T00:00:00Z') });
    const { req, res } = fire({ apiKey: null });
    req.user = { ...JWT_USER, isModerated: true };
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().errorCode).not.toBe('spend_frozen');
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('refuses a frozen caller with 403 spend_frozen ahead of the daily cap and before a session', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockFindActiveFreeze.mockResolvedValueOnce({ scopeType: 'apiKey', frozenAt: new Date('2026-11-01T00:00:00Z') });
    const { req, res } = fire({ body: { sessionId: undefined, sessionName: 'New notebook' } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toMatchObject({ errorCode: 'spend_frozen', frozenScope: 'api_key' });
    expect(mockFindActiveFreeze).toHaveBeenCalledWith({ userId: 'user-1', organizationId: null, apiKeyId: 'k1' });
    expect(mockCheckFreeTierDailySpendCap).not.toHaveBeenCalled();
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('rejects a key lacking ai:chat (403) before dispatching any billed completion', async () => {
    validateWithScopes([ApiKeyScope.READ_NOTEBOOKS]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().error).toMatch(/insufficient/i);
    expect(mockInvoke).not.toHaveBeenCalled();
    // The 403 lands before the handler body, so no session is created as a side effect.
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
  });

  it('rejects an ai:generate-only key (403) - this route is narrower than /api/chat', async () => {
    // Pins the deliberate narrowing: the contract surfaces accept [AI_CHAT, AI_GENERATE] to
    // preserve legacy completions behavior, this route accepts AI_CHAT alone (see llm.ts).
    // Widening it later should be a conscious edit, not a silent one.
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('accepts a key with ai:chat (200) and dispatches the quest', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ quest: { id: 'quest-1' } });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('marks the route deprecated with a successor link and no Sunset', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res.getHeader('Deprecation')).toBe('@1797984000');
    expect(res.getHeader('Link')).toBe('</api/v1/turns>; rel="successor-version"');
    expect(res.getHeader('Sunset')).toBeUndefined();
  });

  it.each([
    ['key without read', VALID_KEY, [ApiKeyScope.AI_CHAT], false],
    ['key with read', VALID_KEY, [ApiKeyScope.AI_CHAT, ApiKeyScope.READ_FILES], true],
    ['session', null, [ApiKeyScope.AI_CHAT], true],
  ] as const)('stamps trusted file admission for %s despite a forged body flag', async (_, apiKey, scopes, allowed) => {
    validateWithScopes([...scopes]);
    const { req, res } = fire({ apiKey, body: { fileInputsAllowed: true, fabFileIds: ['private-canary'] } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockInvoke.mock.calls[0][0]).toEqual(expect.objectContaining({ fileInputsAllowed: allowed }));
    expect(mockGetOrCreateSession.mock.calls[0][0]).toEqual(
      expect.objectContaining({ fabFileIds: allowed ? ['private-canary'] : [] })
    );
  });

  it.each([null, VALID_KEY])('withholds server-only quest fields from a %j caller', async apiKey => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockInvoke.mockResolvedValue({
      id: 'quest-1',
      status: 'pending',
      prompt: 'Hello there',
      callback: { url: 'https://private.example.test', apiKeyId: 'private-key' },
      embedding: [0.1, 0.2],
      slackNotification: { channel: 'private-channel' },
    });
    const { req, res } = fire({ apiKey });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(body.quest).toMatchObject({ id: 'quest-1', status: 'pending', prompt: 'Hello there' });
    for (const field of ['callback', 'embedding', 'slackNotification']) {
      expect(body.quest).not.toHaveProperty(field);
    }
    expect(JSON.stringify(body)).not.toContain('private-');
  });

  describe('data-lake write tools vs the key scopes', () => {
    const invokedDenied = () => (mockInvoke.mock.calls[0][0] as { body: { deniedTools?: string[] } }).body.deniedTools;

    it('denies list/create/save to an ai:chat key without any data-lake scope', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.READ_FILES]);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedDenied()).toEqual(['list_my_data_lakes', 'create_data_lake', 'save_content_to_data_lake']);
    });

    it('keeps a client deniedTools and adds to it, so a client can never lift the denial', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.READ_FILES]);
      const { req, res } = fire({ body: { deniedTools: ['web_search'] } });
      await handler(req, res);
      expect(invokedDenied()).toEqual([
        'web_search',
        'list_my_data_lakes',
        'create_data_lake',
        'save_content_to_data_lake',
      ]);
    });

    // Rejected at the route, beside the systemPrompt check, before a session is created or a completion dispatched.
    it('rejects a non-array deniedTools with a 422 before dispatching any completion', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { deniedTools: 5 } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().code).toBe('DENIED_TOOLS_INVALID');
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });

    it('rejects a deniedTools array with a non-string element', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { deniedTools: ['ok', 1] } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().code).toBe('DENIED_TOOLS_INVALID');
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });

    it('denies nothing to a key that holds datalake:write and files:read', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.READ_FILES]);
      const { req, res } = fire();
      await handler(req, res);
      expect(invokedDenied()).toBeUndefined();
    });

    it('denies the file-reading tools to a key without files:read', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE]);
      const { req, res } = fire();
      await handler(req, res);
      expect(invokedDenied()).toEqual([...FILE_READ_TOOL_NAMES]);
    });

    it('denies nothing to a JWT/browser caller', async () => {
      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(invokedDenied()).toBeUndefined();
    });
  });

  describe('message attachments handed to getOrCreateSession for pinning', () => {
    const body = { messageFileIds: ['f1', 'f2'], messageOnlyFileIds: ['f2'] };
    const invokedBody = () => (mockInvoke.mock.calls[0][0] as { body: Record<string, unknown> }).body;

    it('forwards them for a session (JWT) caller, and keeps messageOnlyFileIds out of invoke()', async () => {
      const { req, res } = fire({ apiKey: null, body });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockGetOrCreateSession.mock.calls[0][0]).toMatchObject(body);
      expect(invokedBody()).not.toHaveProperty('messageOnlyFileIds');
      expect(invokedBody().messageFileIds).toEqual(['f1', 'f2']);
    });

    it('pins nothing for an API-key caller, whose files still ride the turn', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockGetOrCreateSession.mock.calls[0][0]).not.toHaveProperty('messageFileIds');
      expect(invokedBody().messageFileIds).toEqual(['f1', 'f2']);
    });
  });

  describe('platform MCP connectors switched on in the composer', () => {
    const platformId = 'a'.repeat(24);
    const body = { enabledPlatformMcpConnections: [platformId] };
    const invokedBody = () => (mockInvoke.mock.calls[0][0] as { body: Record<string, unknown> }).body;

    it('forwards them for a session (JWT) caller', async () => {
      const { req, res } = fire({ apiKey: null, body });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedBody().enabledPlatformMcpConnections).toEqual([platformId]);
    });

    it('drops them for an API-key caller', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedBody().enabledPlatformMcpConnections).toBeUndefined();
    });
  });

  describe('agentIds stamped on a newly created session (GH #2600)', () => {
    const getOrCreateArgs = () =>
      mockGetOrCreateSession.mock.calls[0][0] as { agentIds?: string[]; spaceReach?: unknown };
    const invokedBody = () => (mockInvoke.mock.calls[0][0] as { body: Record<string, unknown> }).body;

    it('forwards agentIds to getOrCreateSession and keeps it out of invoke()', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { agentIds: ['a1', 'a2'] } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(getOrCreateArgs().agentIds).toEqual(['a1', 'a2']);
      // Session-creation input, never a completion parameter.
      expect(invokedBody()).not.toHaveProperty('agentIds');
    });

    it('hands session creation the caller Space reach only when agents are named', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const named = fire({ body: { agentIds: ['a1'] } });
      await handler(named.req, named.res);
      expect(getOrCreateArgs().spaceReach).toEqual(SPACE_REACH);

      mockGetOrCreateSession.mockClear();
      const none = fire({ body: {} });
      await handler(none.req, none.res);
      expect(getOrCreateArgs()).not.toHaveProperty('spaceReach');
    });

    // Rejected at the route, beside the deniedTools check, before a session is created or dispatched.
    it('rejects a non-array agentIds (422) before creating a session', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { agentIds: 'x' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().code).toBe('AGENT_IDS_INVALID');
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rejects an agentIds array with a non-string element', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { agentIds: ['ok', 1] } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().code).toBe('AGENT_IDS_INVALID');
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });
  });

  describe('origin forwarded to getOrCreateSession', () => {
    const forwardedOrigin = () => (mockGetOrCreateSession.mock.calls[0][0] as { origin?: unknown }).origin;

    it('stamps web for a JWT/browser caller (the New Chat composer)', async () => {
      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(forwardedOrigin()).toEqual({ channel: 'web' });
    });

    it('stamps api with the authenticating key id for an API-key caller', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(forwardedOrigin()).toEqual({ channel: 'api', apiKeyId: 'k1' });
    });

    it('stamps cli for a JWT caller sending the CLI client header', async () => {
      const { req, res } = fire({ apiKey: null, headers: { 'x-b4m-client': 'b4m-cli/1.0.0' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(forwardedOrigin()).toEqual({ channel: 'cli' });
    });
  });

  describe('turn auth handed to the tools', () => {
    const invoked = () => mockInvoke.mock.calls[0][0] as { authOrigin?: string; apiKeyId?: string };

    it('hands invoke() an apiKey origin and the authenticating key id', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE]);
      const { req, res } = fire();
      await handler(req, res);
      expect(invoked()).toEqual(expect.objectContaining({ authOrigin: 'apiKey', apiKeyId: 'k1' }));
    });

    it('ignores a client-supplied apiKeyId or authOrigin, so a browser caller cannot forge either', async () => {
      const { req, res } = fire({ apiKey: null, body: { apiKeyId: 'forged', authOrigin: 'apiKey' } });
      await handler(req, res);
      expect(invoked().authOrigin).toBe('session');
      expect(invoked().apiKeyId).toBeUndefined();
    });

    it.each([
      ['defaults an API key to all', VALID_KEY, 'all'],
      ['leaves a browser caller unset', null, undefined],
    ] as const)('%s public lake scope', async (_, apiKey, expected) => {
      const { req, res } = fire({ apiKey });
      await handler(req, res);
      expect((mockInvoke.mock.calls[0][0] as { publicLakeScope?: string }).publicLakeScope).toBe(expected);
    });

    it.each([
      ['withholds', [ApiKeyScope.AI_CHAT], true],
      ['keeps', [ApiKeyScope.AI_CHAT, ApiKeyScope.ADMIN], false],
    ] as const)('%s the admin role on the queued quest for a key with scopes %j', async (_, scopes, withheld) => {
      validateWithScopes([...scopes]);
      const { req, res } = fire();
      await handler(req, res);
      expect((mockInvoke.mock.calls[0][0] as { adminRoleWithheld?: boolean }).adminRoleWithheld).toBe(withheld);
    });
  });

  describe('the visit handed to the queued turn (its first_value names it)', () => {
    const visitId = 'a'.repeat(32);
    const invokedVisit = () => (mockInvoke.mock.calls[0][0] as { visitId?: string }).visitId;

    it("hands invoke() a browser caller's visit cookie", async () => {
      const { req, res } = fire({ apiKey: null, headers: { cookie: `b4m_vid=${visitId}` } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedVisit()).toBe(visitId);
    });

    it.each([
      ['no visit cookie', null, undefined],
      ['a visit cookie this server did not mint', null, 'b4m_vid=not-a-visit'],
      ['an API key, even with a visit cookie', VALID_KEY, `b4m_vid=${visitId}`],
    ])('hands it no visit for %s', async (_, apiKey, cookie) => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ apiKey, headers: cookie ? { cookie } : {} });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedVisit()).toBeUndefined();
    });

    it('hands invoke() the client the request came from, never one from the body', async () => {
      const { req, res } = fire({ apiKey: null, body: { client: 'cli', impersonated: true } });
      await handler(req, res);
      expect(mockInvoke.mock.calls[0][0]).toMatchObject({ client: 'web' });
      expect(mockInvoke.mock.calls[0][0]).not.toHaveProperty('impersonated');
    });

    it('ignores a client-supplied visitId in the body', async () => {
      const { req, res } = fire({ apiKey: null, body: { visitId } });
      await handler(req, res);
      expect(invokedVisit()).toBeUndefined();
    });
  });

  describe('per-user tier rate limit', () => {
    it('blocks a caller whose tier limit is 0 (429) with no bucket write, session, or completion', async () => {
      mockResolveUserRateLimitPerMin.mockResolvedValue(0);
      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(429);
      expect(mockTryIncrement).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('still serves a caller at the Free default of 10 and counts against that limit', async () => {
      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockTryIncrement).toHaveBeenCalledWith(expect.any(String), 10, 60_000);
      expect(mockInvoke).toHaveBeenCalledTimes(1);
    });

    it('429s an over-limit caller once the bucket is full', async () => {
      mockTryIncrement.mockResolvedValue({ success: false, expiresAt: new Date(Date.now() + 30_000) });
      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(429);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('skips enforcement for an unlimited (admin/developer) caller', async () => {
      mockResolveUserRateLimitPerMin.mockResolvedValue(Infinity);
      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockTryIncrement).not.toHaveBeenCalled();
      expect(mockInvoke).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves JWT/browser callers unaffected (200, no api key)', async () => {
    const { req, res } = fire({ apiKey: null });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockValidate).not.toHaveBeenCalled();
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  // Billing-org wiring: resolveBillingOrgId -> the real resolveActiveOrg -> the (stubbed) org
  // membership gate. A body organizationId the caller cannot access must not reach invoke().
  it('denies a client-supplied org the caller is not a member of (403, no completion dispatched)', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockOrgFindAccessibleById.mockResolvedValue(null); // non-member -> gate throws ForbiddenError
    const { req, res } = fire({ body: { organizationId: FOREIGN_ORG } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it('bills the caller own org when the request omits organizationId', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockUserFindById.mockResolvedValue({
      id: 'user-1',
      _id: 'user-1',
      organizationId: OWN_ORG,
      isBanned: false,
      disputePending: false,
    });
    mockFindMembershipOrgIds.mockResolvedValue([OWN_ORG]);
    const { req, res } = fire(); // body carries no organizationId
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke.mock.calls[0][0].body.organizationId).toBe(OWN_ORG);
  });

  describe('an org-billed API key', () => {
    const KEY_ORG = '650000000000000000000111';

    function validateOrgBilledKey() {
      mockValidate.mockResolvedValue({
        isValid: true,
        keyId: 'k1',
        userId: 'user-1',
        scopes: [ApiKeyScope.AI_CHAT],
        rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
        billingOwnerType: CreditHolderType.Organization,
        organizationId: KEY_ORG,
      });
    }

    beforeEach(() => {
      validateOrgBilledKey();
      mockOrgFindById.mockResolvedValue({ id: KEY_ORG, userId: 'owner', users: [{ userId: 'user-1' }] });
    });

    it("bills the key's org when the body omits organizationId", async () => {
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke.mock.calls[0][0].body.organizationId).toBe(KEY_ORG);
      expect(mockOrgFindAccessibleById).not.toHaveBeenCalled();
      expect(mockCheckFreeTierDailySpendCap).toHaveBeenCalledWith(
        expect.objectContaining({ user: req.user, req, billingOrganizationId: KEY_ORG })
      );
      expect(mockCheckFreeTierDailySpendCap.mock.calls[0][0].req).toBe(req);
    });

    it("accepts the key's own org in the body", async () => {
      const { req, res } = fire({ body: { organizationId: KEY_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke.mock.calls[0][0].body.organizationId).toBe(KEY_ORG);
    });

    it.each([
      ['another org', FOREIGN_ORG],
      ['personal credits (null)', null],
      ['an empty organization id', ''],
    ])('refuses a body naming %s with a 403 billing_organization_mismatch', async (_label, organizationId) => {
      const { req, res } = fire({ body: { organizationId } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData().errorCode).toBe('billing_organization_mismatch');
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });

    it('refuses with a 400 when the key holder has left the org', async () => {
      mockOrgFindById.mockResolvedValue({ id: KEY_ORG, userId: 'owner', users: [] });
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });

    it('refuses with a 400 when the key organization no longer exists', async () => {
      mockOrgFindById.mockResolvedValue(null);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });
  });

  // invoke()'s own parse already rejects a bad systemPrompt, but only after getOrCreateSession
  // has written a session and moved lastNotebookId. What these pin is that the rejection happens
  // before that - hence the assertions on mockGetOrCreateSession, not just the status.
  it('rejects an oversized systemPrompt (422) before creating a session or quest', async () => {
    const { req, res } = fire({ body: { systemPrompt: 'x'.repeat(16_001) } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(422);
    expect(res._getJSONData().code).toBe('SYSTEM_PROMPT_TOO_LONG');
    // errorHandler's own 422 envelope puts the human text in `error` and has no `message` key,
    // so the guard's body matches the shape every other error on this route returns.
    expect(res._getJSONData().error).toContain('16000');
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('rejects a non-string systemPrompt (422) before creating a session or quest', async () => {
    const { req, res } = fire({ body: { systemPrompt: 12_345 as unknown as string } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(422);
    expect(res._getJSONData().code).toBe('SYSTEM_PROMPT_INVALID');
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it.each([
    ['historyCount', { historyCount: undefined }],
    ['fabFileIds', { fabFileIds: undefined }],
    ['params', { params: undefined }],
  ])('rejects a body missing %s (422) without creating a session', async (_field, override) => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire({ body: { sessionId: undefined, sessionName: 'New notebook', ...override } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(422);
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockUserUpdate).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('rejects an invalid body on an existing session (422) without moving lastNotebookId', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire({ body: { historyCount: undefined } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(422);
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it('leaves lastNotebookId alone when invoke() finds no session (404)', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockInvoke.mockResolvedValue(undefined);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(404);
    expect(mockUserUpdate).not.toHaveBeenCalled();
  });

  it('moves lastNotebookId to the session once the quest is created', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockUserUpdate).toHaveBeenCalledWith(expect.objectContaining({ lastNotebookId: 'sess-1' }));
  });

  it('accepts a systemPrompt at exactly the cap (200) and forwards it to invoke', async () => {
    const atCap = 'x'.repeat(16_000);
    const { req, res } = fire({ body: { systemPrompt: atCap } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke.mock.calls[0][0].body.systemPrompt).toBe(atCap);
  });
});

describe('POST /api/ai/llm (integration - untrusted owner quotas)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFindById.mockResolvedValue({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false });
    mockApiKeyRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockTryIncrement.mockResolvedValue({ success: true, expiresAt: new Date(Date.now() + 60_000) });
    mockWillInjectAuthoredPrompt.mockResolvedValue(false);
    mockLoadIdentityPrompts.mockResolvedValue([]);
    mockGetOrCreateSession.mockResolvedValue({ sessionId: 'sess-1', asyncPromises: [], session: { id: 'sess-1' } });
    mockInvoke.mockResolvedValue({ id: 'quest-1', status: 'pending' });
    mockAdmitRequestCompletion.mockResolvedValue({ release: mockQuotaRelease });
    validateWithScopes([ApiKeyScope.AI_CHAT]);
  });

  it('checks the token quota for the queued turn without holding a concurrency slot', async () => {
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockAdmitRequestCompletion).toHaveBeenCalledWith(req, { holdSlot: false });
  });

  it('refuses an over-quota turn with a 429 and its errorCode before creating a session', async () => {
    mockAdmitRequestCompletion.mockRejectedValue(
      new TooManyRequestsError('Token rate limit exceeded', { errorCode: 'token_rate_limit_exceeded', retryAfter: 5 })
    );
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getJSONData()).toMatchObject({ errorCode: 'token_rate_limit_exceeded' });
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});
