// @vitest-environment node
/**
 * Integration test for POST /api/chat scope enforcement.
 *
 * Like events.integration.test.ts, this imports the REAL handler and drives the
 * full next-connect chain that `baseApi` assembles (logging -> body-size guard ->
 * connectDB -> passport -> apiKeyAuth -> anomaly detection -> rate-limit -> JWT auth ->
 * handler). Only data/AWS edges are stubbed. What this test proves is the piece
 * the passthrough-mocked unit tests cannot: the `baseApi({ requiredScopes })`
 * wiring actually reaches `apiKeyAuth`, so an under-scoped key is rejected with
 * 403 *before* the handler runs.
 *
 * /api/chat opts into `[AI_CHAT, AI_GENERATE]` with OR semantics (parity with
 * /api/ai/v1/completions), so a key holding *either* scope passes.
 *
 * The handler is driven down its async path (wait defaults false) with an
 * explicit sessionId, so `ChatCompletionProcess` and the session-resolution
 * lookups/creation never run - only `ChatCompletionInvoke.invoke` needs to
 * return a quest. The `session resolution` block below drops the explicit
 * sessionId to exercise that resolution directly.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';
import { Logger } from '@bike4mind/observability';
import { ForbiddenError } from '@bike4mind/common';

const {
  mockCheckFreeTierDailySpendCap,
  mockFindActiveFreeze,
  mockValidate,
  mockFindById,
  mockRateLimit,
  mockInvoke,
  mockProcess,
  mockGetSettingsMap,
  mockResolveDefaultChatModel,
  mockResolveCallerDefaultModel,
  mockIsChatModelUsable,
  mockTryIncrement,
  mockResolveUserRateLimitPerMin,
  mockOrgFindAccessibleById,
  mockRecordNonMember,
  mockOrgFindById,
  mockSystemPromptText,
  mockTerminalError,
  mockErrorChargeNotice,
  mockResolvedProjectId,
  mockCreateSession,
  mockFindByIdAndUpdate,
  mockDeleteSession,
  mockSessionFindById,
  mockSettleIfUnfinished,
  mockQuestFindById,
  mockReleaseReservedCredits,
  mockHoldReleaseReason,
  mockSendStatusUpdate,
  waitTurnLimits,
  processCtorOptions,
  fakeCustomMcpHost,
} = vi.hoisted(() => ({
  mockCheckFreeTierDailySpendCap: vi.fn().mockResolvedValue(undefined),
  mockFindActiveFreeze: vi.fn(),
  mockValidate: vi.fn(),
  mockFindById: vi.fn(),
  mockRateLimit: vi.fn(),
  mockInvoke: vi.fn(),
  mockProcess: vi.fn(),
  mockGetSettingsMap: vi.fn(),
  mockResolveDefaultChatModel: vi.fn(),
  mockResolveCallerDefaultModel: vi.fn(async (model: string) => model),
  mockIsChatModelUsable: vi.fn(),
  mockTryIncrement: vi.fn(),
  mockResolveUserRateLimitPerMin: vi.fn(),
  mockOrgFindAccessibleById: vi.fn(),
  mockRecordNonMember: vi.fn().mockResolvedValue(undefined),
  mockOrgFindById: vi.fn(),
  // Fresh-session creation for API-key / newConversation callers (see resolveChatSessionId).
  mockCreateSession: vi.fn(),
  // The lastNotebookId write on the JWT most-recent fallback: asserted NOT to run for
  // API-key / newConversation callers.
  mockFindByIdAndUpdate: vi.fn(),
  // Cleanup of a notebook this request opened when invoke rejects the turn (unknown model).
  mockDeleteSession: vi.fn(),
  mockSessionFindById: vi.fn(),
  // What process() leaves on itself, rather than on the quest: the disclosed text is never
  // persisted. Holds a value only for the tests that opt in.
  mockSystemPromptText: { value: undefined as unknown },
  mockTerminalError: { value: undefined as Error | undefined },
  mockErrorChargeNotice: { value: undefined as string | undefined },
  mockResolvedProjectId: { value: undefined as string | undefined },
  // The wait=true deadline's settle and credit-refund edges (see the over-budget describe).
  mockSettleIfUnfinished: vi.fn(),
  // The persisted row the deadline path decides the recovery from; null falls back to the
  // in-memory quest (the row the handler already holds).
  mockQuestFindById: vi.fn(),
  mockReleaseReservedCredits: vi.fn(),
  mockHoldReleaseReason: { value: 'abandoned' as 'abandoned' | 'unspent' },
  mockSendStatusUpdate: vi.fn(),
  // The real 45s/7s by default; the over-budget tests shrink them so the deadline fires at once.
  waitTurnLimits: { budgetMs: 45_000, windDownMs: 7_000 },
  // Options handed to the inline ChatCompletionProcess constructor.
  processCtorOptions: { value: undefined as Record<string, unknown> | undefined },
  fakeCustomMcpHost: { listConnections: () => [] },
}));

vi.mock('@bike4mind/server-utils/mcpConnections/customMcpToolHost', () => ({ customMcpToolHost: fakeCustomMcpHost }));
vi.mock('@bike4mind/server-utils/callableFunctions/functionToolHost', () => ({
  functionAndConnectorToolHost: vi.fn(() => fakeCustomMcpHost),
}));

const mockResolveCallableFunctions = vi.hoisted(() => vi.fn(async (_user: unknown) => true));
vi.mock('@bike4mind/server-utils/callableFunctions/access', () => ({
  resolveCallableFunctionsEnabled: mockResolveCallableFunctions,
}));

const mockTurnFeatures = vi.hoisted(() => {
  const onFeatureUsed = () => {};
  const flushed: unknown[] = [];
  const created: unknown[] = [];
  const create = (turn: unknown) => {
    created.push(turn);
    return { onFeatureUsed, flush: async () => void flushed.push(turn) };
  };
  return { onFeatureUsed, flushed, created, create };
});
const mockSettleFeatureOperation = vi.hoisted(() => vi.fn(async (_questId: string, _logger: unknown) => {}));
vi.mock('@bike4mind/server-utils/analytics/featureOperations', () => ({
  recordFeatureOperationAttempt: vi.fn(async () => {}),
  settleFeatureOperationFromQuest: mockSettleFeatureOperation,
  createTurnFeatureReporter: mockTurnFeatures.create,
}));

vi.mock('@server/utils/waitTurnDeadline', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  get WAIT_TURN_BUDGET_MS() {
    return waitTurnLimits.budgetMs;
  },
  get WAIT_TURN_WIND_DOWN_MS() {
    return waitTurnLimits.windDownMs;
  },
}));

const RATE_LIMIT_HEADERS = {
  'X-RateLimit-Limit-Minute': '60',
  'X-RateLimit-Remaining-Minute': '59',
  'X-RateLimit-Reset-Minute': '0',
  'X-RateLimit-Limit-Day': '1000',
  'X-RateLimit-Remaining-Day': '999',
  'X-RateLimit-Reset-Day': '0',
};

vi.mock('@bike4mind/server-utils/billing/keySpendMeter', () => ({
  keySpendMeterDb: {
    userApiKeys: {
      findSpendState: vi.fn().mockResolvedValue(null),
      incrementSpend: vi.fn().mockResolvedValue(undefined),
    },
    oauthGrants: {
      findSpendState: vi.fn().mockResolvedValue(null),
      findSpendStateById: vi.fn().mockResolvedValue(null),
      incrementMonthlySpend: vi.fn().mockResolvedValue(undefined),
      incrementMonthlySpendById: vi.fn().mockResolvedValue(undefined),
    },
  },
}));
// The Mongo-backed per-API-key rate-limit counter (buffers forever against a
// stubbed connectDB otherwise). Overridable per-test.
vi.mock('@bike4mind/server-utils/billing/freeTierDailyCapGate', () => ({
  checkFreeTierDailySpendCap: (...args: unknown[]) => mockCheckFreeTierDailySpendCap(...args),
  isFreeTierDailyCapError: (error: unknown) =>
    (error as { additionalInfo?: { errorCode?: string } }).additionalInfo?.errorCode === 'daily_free_limit_reached',
}));

vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  // Keep the real (pure) extractApiKeyFromHeaders - apiKeyAuth imports it now; only
  // checkApiKeyRateLimit is stubbed.
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockRateLimit(...a),
}));

// Keep fire-and-forget analytics writes from touching the DB.
vi.mock('@bike4mind/server-utils/utils/orgBillingAudit', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  recordAdminNonMemberBilling: (...a: unknown[]) => mockRecordNonMember(...a),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));

// The per-user tier rate-limit middleware resolves the caller's limit from their
// active subscriptions (a Mongo read via subscriptionRepository). This test stubs
// connectDB, so that read would buffer forever - stub it instead.
//
// It resolves to a FINITE limit by default. An earlier `Infinity` here meant the
// limiter short-circuited before its counter, so no chat test - happy path included -
// ever exercised the increment, and the whole rate-limit-vs-validation ordering was
// untested. Individual tests override it.
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({
  resolveUserRateLimitPerMin: (...a: unknown[]) => mockResolveUserRateLimitPerMin(...a),
}));

// Chat's own in-memory rateLimit + the settings load both reach the DB - stub
// their edges. getSettingsValue stays real (with {} it falls back to the default
// model). SQSService is inert; the tokenizer/default-options are irrelevant to
// the async response.
const { mockOptionsFindUser, mockProcessOptions } = vi.hoisted(() => ({
  mockOptionsFindUser: vi.fn(),
  mockProcessOptions: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  getDefaultChatCompletionOptions: () => ({ db: { users: { findById: mockOptionsFindUser } } }),
  getSharedTokenizer: () => ({}),
  resolveDefaultChatModel: (...a: unknown[]) => mockResolveDefaultChatModel(...a),
  isChatModelUsable: (...a: unknown[]) => mockIsChatModelUsable(...a),
}));
// Passthrough: the free-tier default fallback has its own tests (server/utils/callerModelList.test.ts).
vi.mock('@server/utils/callerModelList', () => ({
  resolveCallerDefaultModel: (...a: unknown[]) => mockResolveCallerDefaultModel(...a),
}));

// Only the data dependencies of the real apiKeyAuth middleware and the chat
// invoke are controlled; header parsing, scope check, and error->status mapping
// all run for real.
vi.mock('@bike4mind/services/sessionService', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  // resolveChatSessionId creates a real notebook through this; the DB edge is stubbed here.
  createSession: (...a: unknown[]) => mockCreateSession(...a),
}));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));

vi.mock('@bike4mind/services/llm', async orig => {
  const actual = await orig<Record<string, unknown>>();
  class MockChatCompletionInvoke {
    prefetchedSession = undefined;
    prefetchedOrganization = undefined;
    resolvedProjectId = mockResolvedProjectId.value;
    invoke = (...a: unknown[]) => mockInvoke(...a);
  }
  // The wait=true path constructs this directly; the async-path tests never reach it.
  class MockChatCompletionProcess {
    constructor(options: Record<string, unknown>) {
      processCtorOptions.value = options;
      mockProcessOptions(options);
    }
    pipelinePhases = undefined;
    get terminalError() {
      return mockTerminalError.value;
    }
    get errorChargeNotice() {
      return mockErrorChargeNotice.value;
    }
    get systemPromptText() {
      return mockSystemPromptText.value;
    }
    process = (...a: unknown[]) => mockProcess(...a);
    releaseReservedCredits = (...a: unknown[]) => mockReleaseReservedCredits(...a);
    holdReleaseReason = () => mockHoldReleaseReason.value;
    sendStatusUpdate = (...a: unknown[]) => mockSendStatusUpdate(...a);
  }
  return {
    ...actual,
    ChatCompletionProcess: MockChatCompletionProcess,
    ChatCompletionInvoke: MockChatCompletionInvoke,
  };
});
vi.mock('@bike4mind/services/llm/ChatCompletionInvoke', async () => ({
  ChatCompletionInvoke: (await import('@bike4mind/services/llm')).ChatCompletionInvoke,
}));

vi.mock('@bike4mind/utils/settings', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  getSettingsMap: (...a: unknown[]) => mockGetSettingsMap(...a),
}));
vi.mock('@bike4mind/utils/queue', () => ({ SQSService: class {} }));

// connectDB must not hit Mongo; User.findById is stubbed so apiKeyAuth's user
// lookup resolves; cacheRepository backs chat's in-memory rateLimit middleware.
vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), {
      findById: (...a: unknown[]) => mockFindById(...a),
      // The JWT most-recent fallback writes lastNotebookId; the API-key / newConversation paths
      // must never reach it.
      findByIdAndUpdate: (...a: unknown[]) => mockFindByIdAndUpdate(...a),
    }),
    cacheRepository: {
      ...(actual.cacheRepository as object),
      // Hoisted so tests can assert the per-user limiter actually ran, and drive
      // the over-limit path.
      tryIncrementWithinLimitFixedWindow: (...a: unknown[]) => mockTryIncrement(...a),
    },
    // resolveActiveOrg validates a request-supplied organizationId against the caller's
    // memberships via this gate. Non-admin callers in these tests hit findAccessibleById.
    organizationRepository: {
      ...(actual.organizationRepository as object),
      // apiKeyBillingOrg reads the key's billing org to check it still exists and holds the holder.
      findById: (...a: unknown[]) => mockOrgFindById(...a),
      shareable: {
        ...((actual.organizationRepository as { shareable?: object })?.shareable ?? {}),
        findAccessibleById: (...a: unknown[]) => mockOrgFindAccessibleById(...a),
      },
    },
  };
});
vi.mock('@bike4mind/database/models/auth/SessionModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    // Removes a notebook this request opened when invoke rejects the turn; createSession itself is
    // stubbed (above), so this is the only session-repository edge the handler touches.
    sessionRepository: {
      ...(actual.sessionRepository as object),
      delete: (...a: unknown[]) => mockDeleteSession(...a),
      // The hosted MCP notebook-ownership check (the in-process dispatch describe below).
      findById: (...a: unknown[]) => mockSessionFindById(...a),
    },
  };
});
vi.mock('@bike4mind/database/models/billing/SpendFreezeModel', () => ({
  spendFreezeRepository: { findActiveForSubject: (...a: unknown[]) => mockFindActiveFreeze(...a) },
}));
vi.mock('@bike4mind/database/models/content/QuestModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    questRepository: {
      ...(actual.questRepository as object),
      findById: (...a: unknown[]) => mockQuestFindById(...a),
      settleIfUnfinished: (...a: unknown[]) => mockSettleIfUnfinished(...a),
    },
  };
});
vi.mock('@bike4mind/database/connect', () => ({
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), {
      findById: (...a: unknown[]) => mockFindById(...a),
      // The JWT most-recent fallback writes lastNotebookId; the API-key / newConversation paths
      // must never reach it.
      findByIdAndUpdate: (...a: unknown[]) => mockFindByIdAndUpdate(...a),
    }),
  };
});
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    cacheRepository: {
      ...(actual.cacheRepository as object),
      // Hoisted so tests can assert the per-user limiter actually ran, and drive
      // the over-limit path.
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
      // apiKeyBillingOrg reads the key's billing org to check it still exists and holds the holder.
      findById: (...a: unknown[]) => mockOrgFindById(...a),
      shareable: {
        ...((actual.organizationRepository as { shareable?: object })?.shareable ?? {}),
        findAccessibleById: (...a: unknown[]) => mockOrgFindAccessibleById(...a),
      },
    },
  };
});

// A successful JWT verifier for the "JWT unaffected" case. authMiddleware is
// preserved; only the final `auth` verifier is overridden, and only when no
// user is already set (so it never clobbers the api-key path).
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

// Admits everything by default; the quota describe below drives refusals and slot releases.
const { mockAdmitApiKeyCompletion, mockQuotaRelease } = vi.hoisted(() => ({
  mockAdmitApiKeyCompletion: vi.fn(async () => ({ release: async () => {} })),
  mockQuotaRelease: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  admitApiKeyCompletion: (...a: unknown[]) => mockAdmitApiKeyCompletion(...a),
}));

import handler from '../chat';
import { markInProcessDispatch } from '@server/mcp/hosted/dispatchMarker';
import {
  FILE_READ_TOOL_NAMES,
  B4MLLMToolsList,
  HOSTED_MCP_DENIED_TOOL_NAMES,
  MEDIA_GENERATION_TOOL_NAMES,
  ApiKeyScope,
  BadRequestError,
  CreditHolderType,
  TooManyRequestsError,
} from '@bike4mind/common';
import { Types } from 'mongoose';
import { premiumLlmToolNames } from '@bike4mind/server-utils/premiumLlmToolNames';
import { recordFeatureOperationAttempt } from '@bike4mind/server-utils/analytics/featureOperations';

const VALID_KEY = 'sk-test-valid-key';

function fire({
  apiKey = VALID_KEY as string | null,
  bearer = null as string | null,
  body = { message: 'hello', sessionId: 'sess-1' },
  cookie = null as string | null,
}: { apiKey?: string | null; bearer?: string | null; body?: unknown; cookie?: string | null } = {}) {
  const payload = JSON.stringify(body);
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: '/api/chat',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(cookie ? { cookie } : {}),
      },
      body,
    },
    { eventEmitter: EventEmitter }
  );
  // any: node-mocks-http mocks aren't structurally the Express Request/Response
  // the next-connect handler is typed against; the sibling tests cast the same way.
  return { req: req as any, res: res as any };
}

// A valid key whose scopes we set per-test.
function validateWithScopes(scopes: ApiKeyScope[] | string[], key: Record<string, unknown> = {}) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: 'user-1',
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    ...key,
  });
}

describe('POST /api/chat (integration — scope enforcement via real middleware chain)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindActiveFreeze.mockResolvedValue(null);
    mockGetSettingsMap.mockResolvedValue({});
    mockInvoke.mockResolvedValue({ id: 'quest-1', status: 'queued' });
    mockFindById.mockReturnValue(
      Promise.resolve({
        id: 'user-1',
        _id: 'user-1',
        isBanned: false,
        disputePending: false,
        organizationId: undefined,
      })
    );
    mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockResolveUserRateLimitPerMin.mockResolvedValue(60);
    mockTryIncrement.mockResolvedValue({ success: true, expiresAt: new Date(Date.now() + 60_000) });
    mockCreateSession.mockResolvedValue({ id: 'new-session' });
    mockFindByIdAndUpdate.mockResolvedValue(undefined);
    mockDeleteSession.mockResolvedValue(undefined);
    // Hosted-path shape: no apiKeys/models, so chat.ts skips the self-host usability guard.
    mockResolveDefaultChatModel.mockImplementation(
      async ({ configuredModel }: { configuredModel?: string | null }) => ({
        model: configuredModel || 'test-default-model',
      })
    );
    mockIsChatModelUsable.mockReturnValue(true);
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

  it('sets no daily credit headers when the cap does not apply', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res.getHeader('X-Daily-Credits-Remaining')).toBeUndefined();
  });

  it.each([
    ['API key', VALID_KEY, { message: 'hello' }],
    ['new conversation', null, { message: 'hello', newConversation: true }],
    ['inline completion', VALID_KEY, { message: 'hello', wait: true }],
  ] as const)('rejects a capped %s before creating a notebook or quest', async (_label, apiKey, body) => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockCheckFreeTierDailySpendCap.mockRejectedValueOnce(
      new TooManyRequestsError('Daily free-tier credit limit reached. Try again tomorrow.', {
        errorCode: 'daily_free_limit_reached',
        retryAfter: 3600,
      })
    );
    const { req, res } = fire({ apiKey, body });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getJSONData()).toMatchObject({ errorCode: 'daily_free_limit_reached' });
    expect(res.getHeader('Retry-After')).toBe('3600');
    expect(mockCheckFreeTierDailySpendCap).toHaveBeenCalledWith(
      expect.objectContaining({ user: req.user, req, billingOrganizationId: undefined })
    );
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockFindByIdAndUpdate).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it.each([
    ['API key', VALID_KEY, { message: 'hello' }],
    ['new conversation', null, { message: 'hello', newConversation: true }],
    ['inline completion', VALID_KEY, { message: 'hello', wait: true }],
  ] as const)('refuses a frozen %s with 403 spend_frozen ahead of the daily cap', async (_label, apiKey, body) => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockFindActiveFreeze.mockResolvedValueOnce({ scopeType: 'User', frozenAt: new Date('2026-11-01T00:00:00Z') });
    const { req, res } = fire({ apiKey, body });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toMatchObject({ errorCode: 'spend_frozen', frozenScope: 'user' });
    expect(mockFindActiveFreeze).toHaveBeenCalledWith({
      userId: req.user.id,
      organizationId: null,
      apiKeyId: apiKey ? 'k1' : null,
    });
    expect(mockCheckFreeTierDailySpendCap).not.toHaveBeenCalled();
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('rejects a key holding neither ai:chat nor ai:generate (403)', async () => {
    validateWithScopes([ApiKeyScope.READ_FILES]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().error).toMatch(/insufficient/i);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('accepts a key with ai:chat (2xx) and queues the quest', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: 'quest-1', message_received: true });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('denies the data-lake tools to a chat key without any data-lake scope', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.READ_FILES]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect((mockInvoke.mock.calls[0][0] as { body: { deniedTools?: string[] } }).body.deniedTools).toEqual([
      'list_my_data_lakes',
      'create_data_lake',
      'save_content_to_data_lake',
    ]);
  });

  it('denies nothing to a chat key that holds datalake:write and files:read', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.READ_FILES]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect((mockInvoke.mock.calls[0][0] as { body: { deniedTools?: string[] } }).body.deniedTools).toBeUndefined();
  });

  it('denies the file-reading tools to a chat key without files:read', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE]);
    const { req, res } = fire();
    await handler(req, res);
    expect((mockInvoke.mock.calls[0][0] as { body: { deniedTools?: string[] } }).body.deniedTools).toEqual([
      ...FILE_READ_TOOL_NAMES,
    ]);
  });

  it('hands invoke() an apiKey origin and the key id, so a tool-driven lake write is audited as the key', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(mockInvoke.mock.calls[0][0]).toEqual(expect.objectContaining({ authOrigin: 'apiKey', apiKeyId: 'k1' }));
  });

  it.each([
    ['key without read', VALID_KEY, [ApiKeyScope.AI_CHAT], false],
    ['key with read', VALID_KEY, [ApiKeyScope.AI_CHAT, ApiKeyScope.READ_FILES], true],
    ['session', null, [ApiKeyScope.AI_CHAT], true],
  ] as const)('stamps trusted file admission for %s on both chat paths', async (_, apiKey, scopes, allowed) => {
    validateWithScopes([...scopes]);
    const { req, res } = fire({
      apiKey,
      body: {
        message: 'hello',
        sessionId: 'sess-1',
        wait: true,
        fileInputsAllowed: true,
      },
    });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockInvoke.mock.calls[0][0]).toEqual(expect.objectContaining({ fileInputsAllowed: allowed }));
    expect(mockProcess.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        body: expect.objectContaining({ fileInputsAllowed: allowed }),
      })
    );
  });

  it('runs a wait=true process() in the project invoke() resolved', async () => {
    mockResolvedProjectId.value = 'project-1';
    try {
      const { req, res } = fire({ apiKey: null, body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
    } finally {
      mockResolvedProjectId.value = undefined;
    }
    expect(mockProcess.mock.calls[0][0]).toEqual(
      expect.objectContaining({ body: expect.objectContaining({ projectId: 'project-1' }) })
    );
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

  it.each([
    ['withholds', [ApiKeyScope.AI_CHAT], false],
    ['keeps', [ApiKeyScope.AI_CHAT, ApiKeyScope.ADMIN], true],
  ] as const)(
    '%s the admin role from a wait=true tool that re-reads the owner, for a key with scopes %j',
    async (_, scopes, expected) => {
      validateWithScopes([...scopes]);
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      const { users } = (
        mockProcessOptions.mock.calls[0][0] as { db: { users: { findById: (id: string) => unknown } } }
      ).db;
      mockOptionsFindUser.mockResolvedValueOnce({ id: 'user-1', isAdmin: true });
      expect(((await users.findById('user-1')) as { isAdmin?: boolean }).isAdmin).toBe(expected);
    }
  );

  it('settles the feature operation from the quest when a wait=true process() throws', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockProcess.mockRejectedValueOnce(new Error('provider exploded'));
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    mockSettleFeatureOperation.mockClear();
    await handler(req, res).catch(() => {});
    // Once when the attempt is recorded, once more after the failed turn.
    expect(mockSettleFeatureOperation.mock.calls).toEqual([
      ['quest-1', expect.anything()],
      ['quest-1', expect.anything()],
    ]);
  });

  it('reports the features a wait=true turn used under its client, and waits for them when it fails', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockTurnFeatures.created.length = 0;
    mockTurnFeatures.flushed.length = 0;
    mockProcess.mockRejectedValueOnce(new Error('provider exploded'));
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res).catch(() => {});
    expect(mockTurnFeatures.created).toEqual([expect.objectContaining({ client: 'api' })]);
    expect(mockTurnFeatures.flushed).toHaveLength(1);
    expect(mockProcessOptions).toHaveBeenCalledWith(
      expect.objectContaining({ onFeatureUsed: mockTurnFeatures.onFeatureUsed })
    );
    const { functionAndConnectorToolHost } = await import('@bike4mind/server-utils/callableFunctions/functionToolHost');
    expect(functionAndConnectorToolHost).toHaveBeenLastCalledWith('chat', { client: 'api' });
    expect(mockInvoke.mock.calls[0][0]).toMatchObject({ client: 'api' });
  });

  it('hands a wait=true process() a resolver that asks whether callable functions are on for the caller', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    const { callableFunctionsResolver } = mockProcess.mock.calls[0][0] as {
      callableFunctionsResolver: () => Promise<boolean>;
    };

    await expect(callableFunctionsResolver()).resolves.toBe(true);
    expect(processCtorOptions.value?.user).toMatchObject({ id: 'user-1' });
    expect(mockResolveCallableFunctions).toHaveBeenCalledWith(processCtorOptions.value?.user);
  });

  describe.each([
    {
      name: 'a retired id is swapped for its successor',
      browser: true,
      requested: 'retired-model',
      promptMeta: { model: { name: 'successor-model' }, redirectedFrom: 'retired-model' },
      answered: 'successor-model',
    },
    {
      name: 'nothing is redirected',
      browser: false,
      requested: 'requested-model',
      promptMeta: { model: { name: 'requested-model' } },
      answered: 'requested-model',
    },
    {
      name: 'invoke reports no model',
      browser: false,
      requested: 'requested-model',
      promptMeta: undefined,
      answered: 'requested-model',
    },
  ])('response model when $name', ({ browser, requested, promptMeta, answered }) => {
    it.each([false, true])('names the model that answered (wait: %s)', async wait => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      mockInvoke.mockResolvedValue({ id: 'quest-1', status: 'queued', promptMeta });
      const { req, res } = fire({
        apiKey: browser ? null : VALID_KEY,
        body: { message: 'hello', sessionId: 'sess-1', model: requested, wait },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().model).toBe(answered);
    });
  });

  describe('public lake scope on both chat paths', () => {
    const scopes = () => ({
      invoked: (mockInvoke.mock.calls[0][0] as { publicLakeScope?: string }).publicLakeScope,
      processed: (mockProcess.mock.calls[0][0] as { body: { publicLakeScope?: string } }).body.publicLakeScope,
    });

    it.each([
      ['defaults an API key to all', VALID_KEY, undefined, 'all'],
      ['carries an API key followed', VALID_KEY, 'followed', 'followed'],
      ['leaves a browser caller unset', null, undefined, undefined],
      ['ignores public_lakes from a browser caller', null, 'all', undefined],
    ] as const)('%s', async (_, apiKey, requested, expected) => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        apiKey,
        body: { message: 'hello', sessionId: 'sess-1', wait: true, ...(requested ? { public_lakes: requested } : {}) },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(scopes()).toEqual({ invoked: expected, processed: expected });
    });

    it('rejects an unknown public_lakes value with 422', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', public_lakes: 'some' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });

  it('hands invoke() a session origin and no key id for a JWT/browser caller', async () => {
    const { req, res } = fire({ apiKey: null });
    await handler(req, res);
    expect((mockInvoke.mock.calls[0][0] as { authOrigin?: string }).authOrigin).toBe('session');
    expect((mockInvoke.mock.calls[0][0] as { apiKeyId?: string }).apiKeyId).toBeUndefined();
    expect((mockInvoke.mock.calls[0][0] as { adminRoleWithheld?: boolean }).adminRoleWithheld).toBe(false);
  });

  describe('the visit handed to the queued turn (its first_value names it)', () => {
    const visitId = 'a'.repeat(32);
    const invokedVisit = () => (mockInvoke.mock.calls[0][0] as { visitId?: string }).visitId;

    it("hands invoke() a browser caller's visit cookie", async () => {
      const { req, res } = fire({ apiKey: null, cookie: `b4m_vid=${visitId}` });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedVisit()).toBe(visitId);
    });

    it.each([
      ['no visit cookie', null, null],
      ['an API key, even with a visit cookie', VALID_KEY, `b4m_vid=${visitId}`],
    ])('hands it no visit for %s', async (_, apiKey, cookie) => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ apiKey, cookie });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedVisit()).toBeUndefined();
    });
  });

  it('accepts an ai:generate-only key (2xx) — proves OR semantics', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('rejects a valid key with an empty scope array (403, fail-closed)', async () => {
    validateWithScopes([]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().error).toMatch(/insufficient/i);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('rejects an under-scoped api key even when a valid Bearer JWT is co-present (403 — the presented key wins)', async () => {
    // apiKeyAuth runs before the JWT verifier and 403s on the key's scopes, so a
    // co-present session cannot "rescue" an under-scoped key.
    validateWithScopes([ApiKeyScope.READ_FILES]);
    const { req, res } = fire({ bearer: 'valid-jwt-token' });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().error).toMatch(/insufficient/i);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('leaves JWT/browser callers unaffected (2xx, no api key)', async () => {
    const { req, res } = fire({ apiKey: null });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    // scope validation never ran - this request was never an api-key caller
    expect(mockValidate).not.toHaveBeenCalled();
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  // F1: apiKeyAuth must accept the canonical `Authorization: Bearer b4m_<key>` form
  // (what the OpenAPI spec + code samples advertise), while a Bearer JWT still
  // falls through to JWT auth.
  it('authenticates Authorization: Bearer b4m_<key> as an API key', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire({ apiKey: null, bearer: 'b4m_live_testkey' });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    // Went the API-key route (not JWT): the key validator ran with the Bearer token.
    expect(mockValidate).toHaveBeenCalledWith('b4m_live_testkey', expect.anything(), { recordUse: true });
  });

  it('leaves a Bearer JWT (no b4m_ prefix) to JWT auth, not api-key auth', async () => {
    const { req, res } = fire({ apiKey: null, bearer: 'eyJhbGciOi.jwt.token' });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    // The api-key validator never ran - this was a JWT.
    expect(mockValidate).not.toHaveBeenCalled();
  });

  // The 200 above is NOT load-bearing on its own: this file's JWT stub authenticates
  // any caller, so a completely broken Bearer key path would still answer 200. These
  // assert the api-key ERROR paths, which only a real Bearer extraction can produce.
  it('403s an under-scoped key presented as Bearer', async () => {
    validateWithScopes([ApiKeyScope.READ_FILES]);
    const { req, res } = fire({ apiKey: null, bearer: 'b4m_live_testkey' });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().error).toMatch(/insufficient/i);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('401s an invalid key presented as Bearer', async () => {
    mockValidate.mockResolvedValue({ isValid: false, reason: 'revoked' });
    const { req, res } = fire({ apiKey: null, bearer: 'b4m_live_revoked' });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(401);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  // Only a `b4m_`-prefixed Bearer token is an API key. Anything else must fall
  // through to JWT auth rather than being sent to the key validator.
  it.each(['not_b4m_live_x', 'Bearerb4m_live_x', 'eyJhbGciOi.b4m_live.token'])(
    'does not treat Bearer %s as an api key',
    async token => {
      const { req, res } = fire({ apiKey: null, bearer: token });
      await handler(req, res);
      expect(mockValidate).not.toHaveBeenCalled();
    }
  );

  // Rate limiting must run BEFORE contract validation, or a flood of malformed
  // bodies costs a caller nothing. The discriminator is the limiter's own counter:
  // a 422 alone is returned by either ordering.
  describe('rate limit runs before validation', () => {
    const badBody = { message: 'hi', sessionId: 'sess-1', historyCount: -5 };

    it('counts a malformed body from an api-key caller against the limiter', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: badBody });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockTryIncrement).toHaveBeenCalledTimes(1);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('counts a malformed body from a JWT caller against the limiter', async () => {
      const { req, res } = fire({ apiKey: null, body: badBody });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockTryIncrement).toHaveBeenCalledTimes(1);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('429s an over-limit caller instead of 422ing their malformed body', async () => {
      // The sharpest pre-fix/post-fix discriminator: if validation ran first, this
      // request would never reach the limiter and would answer 422.
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      mockTryIncrement.mockResolvedValue({ success: false, expiresAt: new Date(Date.now() + 30_000) });
      const { req, res } = fire({ body: badBody });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(429);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('429s every request when the resolved limit is 0, without touching the bucket', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      mockResolveUserRateLimitPerMin.mockResolvedValue(0);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(429);
      expect(mockTryIncrement).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('skips enforcement entirely for an unlimited (admin/dev) caller', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      mockResolveUserRateLimitPerMin.mockResolvedValue(Infinity);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockTryIncrement).not.toHaveBeenCalled();
    });
  });

  it('starts a model-less request on the caller-specific default when it differs from the admin default', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockResolveDefaultChatModel.mockResolvedValueOnce({ model: 'admin-default' });
    mockResolveCallerDefaultModel.mockResolvedValueOnce('allowlisted-model');
    const { req, res } = fire();
    await handler(req, res);
    expect(res.statusCode).toBeLessThan(300);
    expect(mockResolveCallerDefaultModel).toHaveBeenCalledWith(
      'admin-default',
      expect.objectContaining({ id: 'user-1' }),
      expect.anything(),
      // The billing org (none here) whose model policy the default must respect.
      { organizationId: undefined, viaApiKey: true }
    );
    expect((mockInvoke.mock.calls[0][0] as { body: { params: { model?: string } } }).body.params.model).toBe(
      'allowlisted-model'
    );
  });

  it('treats a whitespace-only model as model-less and starts on the default', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockResolveDefaultChatModel.mockResolvedValueOnce({ model: 'admin-default' });
    mockResolveCallerDefaultModel.mockResolvedValueOnce('admin-default');
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', model: '   ' } });
    await handler(req, res);
    expect(res.statusCode).toBeLessThan(300);
    expect((mockInvoke.mock.calls[0][0] as { body: { params: { model?: string } } }).body.params.model).toBe(
      'admin-default'
    );
  });

  it('returns 400 when the resolved default chat model is unusable (self-host, no key, no local model)', async () => {
    // Self-host resolver shape: apiKeys/models ARE present (unlike the hosted default),
    // so chat.ts runs its no-usable-model guard. An empty model list plus an unusable
    // default trips the 400 before any quest is created.
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    mockResolveDefaultChatModel.mockResolvedValue({ model: 'test-default-model', apiKeys: {}, models: [] });
    mockIsChatModelUsable.mockReturnValue(false);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData().error).toMatch(/no usable default chat model/i);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  // Behaviour change: extracting the schema to the contract dropped
  // `historyCount`'s `.catch(10)` in favour of `.default(10)` (fail loud). An
  // invalid value now 422s instead of silently coercing to 10 (pre-PR behaviour).
  describe('historyCount fail-loud (behaviour change vs pre-contract .catch(10))', () => {
    it('rejects a non-positive historyCount with 422 (previously silently coerced to 10)', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', historyCount: 0 } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('defaults an omitted historyCount to 10 and proceeds (2xx)', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect((mockInvoke.mock.calls[0][0] as { body: { historyCount?: number } }).body.historyCount).toBe(10);
    });
  });

  describe('output-budget minimum', () => {
    it.each(['max_tokens', 'maxTokens', 'maxOutputTokens'])(
      'rejects a tiny %s with 422 before any quest is created',
      async field => {
        validateWithScopes([ApiKeyScope.AI_CHAT]);
        const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', [field]: 8 } });
        await handler(req, res);
        expect(res._getStatusCode()).toBe(422);
        expect(mockInvoke).not.toHaveBeenCalled();
      }
    );

    it.each(['max_tokens', 'maxTokens', 'maxOutputTokens'])('forwards a %s at the minimum (2xx)', async field => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', [field]: 16 } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(
        (mockInvoke.mock.calls[0][0] as { body: { params: { max_tokens?: number } } }).body.params.max_tokens
      ).toBe(16);
    });
  });

  // Persisted on promptMeta by ChatCompletionInvoke so the tool-calling scorecard can split by it.
  describe('toolMode forwarding', () => {
    const invokedToolMode = () => (mockInvoke.mock.calls[0][0] as { body: { toolMode?: unknown } }).body.toolMode;

    it.each(['fast', 'smart'] as const)('forwards a request toolMode of %s to the invoke body', async toolMode => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', toolMode } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedToolMode()).toBe(toolMode);
    });

    it('leaves toolMode unset when the request names none', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedToolMode()).toBeUndefined();
    });
  });

  describe('chat turns made with an MCP key (hosted or stdio)', () => {
    type InvokedBody = { deniedTools?: string[]; skipAutoOffers?: boolean; disableUserIntegrations?: boolean };
    const invokedBody = () => (mockInvoke.mock.calls[0][0] as { body: InvokedBody }).body;
    const SMART = { message: 'hi', toolMode: 'smart', tools: ['web_search'] };
    const MCP_KEY = { explicitScopeOnly: true };
    const ORG_ID = new Types.ObjectId().toHexString();
    // An org admin can mint an MCP key billed to the org; the hosted door refuses it, but over stdio it reaches here.
    const ORG_BILLED_MCP_KEY = {
      explicitScopeOnly: true,
      billingOwnerType: CreditHolderType.Organization,
      organizationId: ORG_ID,
    };

    async function fireMcp(
      body: Record<string, unknown>,
      {
        hosted = true,
        scopes = [ApiKeyScope.AI_CHAT],
        key = MCP_KEY,
      }: { hosted?: boolean; scopes?: ApiKeyScope[]; key?: Record<string, unknown> } = {}
    ) {
      validateWithScopes(scopes, key);
      const { req, res } = fire({ body });
      if (hosted) markInProcessDispatch(req);
      await handler(req, res);
      return res;
    }

    it.each([
      ['hosted queued', true, false],
      ['hosted inline', true, true],
      ['stdio queued', false, false],
      ['stdio inline', false, true],
    ] as const)(
      '%s: MCP tools-off vetoes forced tools and ignores a caller-supplied denylist',
      async (_label, hosted, wait) => {
        const res = await fireMcp(
          { message: 'hi', toolMode: 'fast', wait, deniedTools: [] },
          {
            hosted,
            scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE, ApiKeyScope.READ_FILES],
          }
        );

        expect(res._getStatusCode()).toBe(200);
        expect(invokedBody().deniedTools).toEqual(expect.arrayContaining([...B4MLLMToolsList, ...premiumLlmToolNames]));
        expect(invokedBody()).toMatchObject({ skipAutoOffers: true, disableUserIntegrations: true });
      }
    );

    it.each([
      ['hosted', true],
      ['stdio', false],
    ])('%s: denies the open-world tools and drops auto offers and user integrations', async (_label, hosted) => {
      const res = await fireMcp(SMART, { hosted });
      expect(res._getStatusCode()).toBe(200);
      expect(invokedBody().deniedTools).toEqual(expect.arrayContaining([...HOSTED_MCP_DENIED_TOOL_NAMES]));
      expect(invokedBody()).toMatchObject({ skipAutoOffers: true, disableUserIntegrations: true });
    });

    it('stdio: an org-billed MCP key gets the same guards', async () => {
      mockOrgFindById.mockResolvedValue({ id: ORG_ID, userId: 'user-1', users: [] });
      const res = await fireMcp(SMART, { hosted: false, key: ORG_BILLED_MCP_KEY });
      expect(res._getStatusCode()).toBe(200);
      expect(invokedBody().deniedTools).toEqual(
        expect.arrayContaining([...HOSTED_MCP_DENIED_TOOL_NAMES, ...MEDIA_GENERATION_TOOL_NAMES])
      );
      expect(invokedBody()).toMatchObject({ skipAutoOffers: true, disableUserIntegrations: true });
    });

    it.each([
      ['hosted', true],
      ['stdio', false],
    ])('%s: denies the media-generation tools to a key without ai:generate', async (_label, hosted) => {
      await fireMcp(SMART, { hosted });
      expect(invokedBody().deniedTools).toEqual(
        expect.arrayContaining([
          'image_generation',
          'edit_image',
          'music_generation',
          'audio_generation',
          'video_generation',
          'production_storyboard',
          'production_generate_shot',
          'production_add_audio',
          'production_assemble',
        ])
      );
    });

    it.each([
      ['hosted', true],
      ['stdio', false],
    ])('%s: denies the lake-write tools to an MCP key holding datalake:write', async (_label, hosted) => {
      await fireMcp(SMART, {
        hosted,
        scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.READ_FILES],
        key: { ...MCP_KEY, exposureCeiling: 'private' },
      });
      expect(invokedBody().deniedTools).toEqual(
        expect.arrayContaining(['create_data_lake', 'save_content_to_data_lake'])
      );
    });

    it('offers the media-generation tools to a key that also holds ai:generate', async () => {
      await fireMcp(SMART, {
        hosted: false,
        scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE, ApiKeyScope.READ_FILES],
      });
      const denied = invokedBody().deniedTools ?? [];
      expect(denied).toEqual(expect.arrayContaining([...HOSTED_MCP_DENIED_TOOL_NAMES]));
      for (const tool of MEDIA_GENERATION_TOOL_NAMES) expect(denied).not.toContain(tool);
    });

    it.each([
      ['hosted', true],
      ['stdio', false],
    ])('%s: runs a turn in a notebook the caller owns', async (_label, hosted) => {
      mockSessionFindById.mockResolvedValue({ id: 'sess-1', userId: 'user-1' });
      const res = await fireMcp({ ...SMART, sessionId: 'sess-1' }, { hosted });
      expect(res._getStatusCode()).toBe(200);
      expect(mockSessionFindById).toHaveBeenCalledWith('sess-1');
    });

    it.each([
      ['hosted', "another user's notebook", true, { id: 'sess-1', userId: 'someone-else' }],
      ['hosted', 'a missing notebook', true, null],
      ['stdio', "another user's notebook", false, { id: 'sess-1', userId: 'someone-else' }],
      ['stdio', 'a missing notebook', false, null],
      ['stdio (org-billed key)', "another user's notebook", false, { id: 'sess-1', userId: 'someone-else' }, true],
    ])('%s: refuses %s with notebook_not_owned before invoking', async (_t, _l, hosted, session, orgBilled = false) => {
      mockSessionFindById.mockResolvedValue(session);
      mockOrgFindById.mockResolvedValue({ id: ORG_ID, userId: 'user-1', users: [] });
      const key = orgBilled ? ORG_BILLED_MCP_KEY : MCP_KEY;
      const res = await fireMcp({ ...SMART, sessionId: 'sess-1' }, { hosted, key });
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData().errorCode).toBe('notebook_not_owned');
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it.each([
      ['a plain API key', {}],
      ['an OAuth exchange key', { explicitScopeOnly: true, oauthExchangeClientId: 'client-1' }],
    ])('changes nothing for %s', async (_label, key) => {
      validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.READ_FILES], key);
      const { req, res } = fire({ body: { ...SMART, sessionId: 'sess-1' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockSessionFindById).not.toHaveBeenCalled();
      expect(invokedBody()).not.toHaveProperty('skipAutoOffers');
      expect(invokedBody()).not.toHaveProperty('disableUserIntegrations');
      expect(invokedBody().deniedTools).toBeUndefined();
    });
  });

  // Billing target is an explicit, opt-in choice: a request-supplied `organizationId` bills
  // that org (after membership validation), and its absence bills the caller personally - even
  // for a caller whose account has a home org. The org id flows into the internal request at
  // both top-level `organizationId` and `promptMeta.session.organizationId`. The invoke stub
  // can't observe the downstream credit-holder switch, so we assert the resolved scope it
  // receives instead - that IS the fix.
  describe('billing target (organizationId)', () => {
    const invokedBody = () =>
      mockInvoke.mock.calls[0][0] as {
        body: { organizationId?: unknown; promptMeta?: { session?: { organizationId?: unknown } } };
      };

    it('bills personally (no organizationId) when the request omits it, even for a caller with a home org', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      // The caller's account carries a home org, but the request does not opt into org billing.
      mockFindById.mockReturnValue(
        Promise.resolve({
          id: 'user-1',
          _id: 'user-1',
          isBanned: false,
          disputePending: false,
          organizationId: new Types.ObjectId(),
        })
      );
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const { body } = invokedBody();
      expect(body.organizationId).toBeUndefined();
      expect(body.promptMeta?.session?.organizationId).toBeUndefined();
      // The home-org field is never consulted as a billing source anymore.
      expect(mockOrgFindAccessibleById).not.toHaveBeenCalled();
    });

    it('bills the requested org on both surfaces once membership is validated', async () => {
      const orgId = new Types.ObjectId().toHexString();
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      mockOrgFindAccessibleById.mockResolvedValue({ id: orgId, name: 'Acme' });
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', organizationId: orgId } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const { body } = invokedBody();
      expect(body.organizationId).toBe(orgId);
      expect(body.promptMeta?.session?.organizationId).toBe(orgId);
      expect(mockCheckFreeTierDailySpendCap).toHaveBeenCalledWith(
        expect.objectContaining({ user: req.user, req, billingOrganizationId: orgId })
      );
      expect(mockCheckFreeTierDailySpendCap.mock.calls[0][0].req).toBe(req);
      expect(mockOrgFindAccessibleById).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), orgId);
    });

    it('rejects billing an org the caller does not belong to (403) before creating a quest', async () => {
      const orgId = new Types.ObjectId().toHexString();
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      mockOrgFindAccessibleById.mockResolvedValue(null); // not a member
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', organizationId: orgId } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    describe('audit of an admin naming a non-member org', () => {
      const orgId = new Types.ObjectId().toHexString();

      beforeEach(() => {
        mockFindById.mockReturnValue(
          Promise.resolve({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false, isAdmin: true })
        );
        validateWithScopes([ApiKeyScope.AI_CHAT, ApiKeyScope.ADMIN]);
        mockOrgFindAccessibleById.mockResolvedValue({ id: orgId, name: 'Acme' });
      });

      it('records the named org once before the turn starts', async () => {
        const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', organizationId: orgId } });
        await handler(req, res);
        expect(res._getStatusCode()).toBe(200);
        expect(mockRecordNonMember).toHaveBeenCalledTimes(1);
        expect(mockRecordNonMember).toHaveBeenCalledWith(req, orgId);
      });

      it('fails the request before any spend when the audit write fails', async () => {
        mockRecordNonMember.mockRejectedValueOnce(new Error('audit down'));
        const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', organizationId: orgId } });
        await handler(req, res);
        expect(res._getStatusCode()).toBeGreaterThanOrEqual(500);
        expect(mockInvoke).not.toHaveBeenCalled();
      });

      it('records nothing for a personal turn', async () => {
        const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1' } });
        await handler(req, res);
        expect(mockRecordNonMember).not.toHaveBeenCalled();
      });
    });

    // An org-billed key bills the key's org whether or not the body names one (resolveRequestBillingOrgId).
    // An org-owned key's holder is the org's service account, which is on no roster, so the
    // session-caller membership check (resolveActiveOrg) must not be what decides it.
    describe('with an org-billed API key', () => {
      const orgId = new Types.ObjectId().toHexString();

      beforeEach(() => {
        mockValidate.mockResolvedValue({
          isValid: true,
          keyId: 'k1',
          userId: 'user-1',
          scopes: [ApiKeyScope.AI_CHAT],
          rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
          billingOwnerType: CreditHolderType.Organization,
          organizationId: orgId,
        });
        mockFindById.mockReturnValue(
          Promise.resolve({
            id: 'user-1',
            _id: 'user-1',
            isBanned: false,
            disputePending: false,
            isSystem: true,
            serviceAccountOrganizationId: orgId,
          })
        );
        mockOrgFindById.mockResolvedValue({ id: orgId, userId: 'owner-1', users: [] });
      });

      it.each([
        ['omits an organizationId', { message: 'hi', sessionId: 'sess-1' }],
        ['names the key org', { message: 'hi', sessionId: 'sess-1', organizationId: orgId }],
      ])('bills the key org when the body %s', async (_label, body) => {
        const { req, res } = fire({ body });
        await handler(req, res);
        expect(res._getStatusCode()).toBe(200);
        expect(invokedBody().body.organizationId).toBe(orgId);
        expect(mockOrgFindAccessibleById).not.toHaveBeenCalled();
      });

      it('refuses a body that names a different org (403) before creating a quest', async () => {
        const { req, res } = fire({
          body: { message: 'hi', sessionId: 'sess-1', organizationId: new Types.ObjectId().toHexString() },
        });
        await handler(req, res);
        expect(res._getStatusCode()).toBe(403);
        expect(mockInvoke).not.toHaveBeenCalled();
      });

      it('checks the freeze against the key org, the key and its user', async () => {
        mockFindActiveFreeze.mockResolvedValueOnce({
          scopeType: 'Organization',
          frozenAt: new Date('2026-11-01T00:00:00Z'),
        });
        const { req, res } = fire();
        await handler(req, res);
        expect(res._getStatusCode()).toBe(403);
        expect(res._getJSONData()).toMatchObject({ errorCode: 'spend_frozen', frozenScope: 'organization' });
        expect(mockFindActiveFreeze).toHaveBeenCalledWith({ userId: 'user-1', organizationId: orgId, apiKeyId: 'k1' });
        expect(mockInvoke).not.toHaveBeenCalled();
      });

      it('refuses a holder who is no longer on the key org', async () => {
        mockFindById.mockReturnValue(
          Promise.resolve({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false })
        );
        const { req, res } = fire();
        await handler(req, res);
        expect(res._getStatusCode()).toBe(400);
        expect(mockInvoke).not.toHaveBeenCalled();
      });
    });
  });

  // Output-budget override: the handler must forward a caller-supplied token
  // budget into params.max_tokens regardless of casing. Reasoning models were
  // silently pinned to the 4096 default because Zod stripped the camelCase aliases.
  describe('max_tokens override coalescing', () => {
    const invokedParams = () =>
      (mockInvoke.mock.calls[0][0] as { body: { params: { max_tokens?: number } } }).body.params;

    it('honors snake_case max_tokens', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', max_tokens: 16000 } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedParams().max_tokens).toBe(16000);
    });

    it('honors the camelCase maxTokens alias', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', maxTokens: 16000 } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedParams().max_tokens).toBe(16000);
    });

    it('honors the maxOutputTokens alias', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', maxOutputTokens: 16000 } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedParams().max_tokens).toBe(16000);
    });

    // Absence must stay absent on the wire. Substituting a number here would read
    // downstream as a deliberate caller budget and suppress the model-aware default
    // that gives adaptive reasoning models their output headroom.
    it('forwards no max_tokens at all when no budget is supplied', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedParams().max_tokens).toBeUndefined();
    });
  });

  // Tool selection. `tools` is a top-level field with nothing in the schema marking it
  // conditional on toolMode, so sending it alone used to be a silent no-op: the array was
  // read in exactly one place (the toolMode === 'smart' branch), and the request then took
  // the tools-disabled path, which sends `tools: []`. Nothing covered that shape, which is
  // why the drop was invisible in a green suite.
  describe('tool selection', () => {
    type InvokedBody = {
      tools?: string[];
      enableMementos?: boolean;
      enableAgents?: boolean;
    };
    const invokedBody = () => (mockInvoke.mock.calls[0][0] as { body: InvokedBody }).body;

    it('honors a tools array sent without toolMode instead of dropping it', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', tools: ['web_search'] } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedBody().tools).toEqual(['web_search']);
    });

    // The named tool is intent to enable tools, nothing more. Mementos/Agents
    // stay off, matching smart mode's conservative defaults rather than the legacy
    // enableTools path's full-capability defaults.
    it('enables only tools for a tools-without-toolMode request, not the other capabilities', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', tools: ['web_search'] } });
      await handler(req, res);
      expect(invokedBody()).toMatchObject({
        enableMementos: false,
        enableAgents: false,
      });
    });

    // The response's own `tools` field reported null on this shape, so a caller could not
    // even see that their array had been discarded.
    it('reports the resolved set back on the response, with no toolMode since none was sent', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', tools: ['web_search'] } });
      await handler(req, res);
      expect(res._getJSONData().tools).toEqual({ effectiveTools: ['web_search'] });
    });

    // Unknown ids are dropped by filterKnownTools, so an all-unknown array resolves to
    // nothing and must NOT count as intent to enable tools.
    it('does not enable tools when every named id is unrecognized', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', tools: ['not_a_tool'] } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedBody().tools).toEqual([]);
      expect(invokedBody().enableAgents).toBe(false);
    });

    // No endpoint enumerates the valid ids, so a dropped id must be reported or a typo is
    // indistinguishable from a tool that does not exist in this deployment.
    it('reports an unrecognized id back on the response rather than failing quiet', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', tools: ['websearch'] } });
      await handler(req, res);
      expect(res._getJSONData().tools).toEqual({ effectiveTools: [], unrecognizedTools: ['websearch'] });
    });

    // `unrecognizedTools` describes the ids, not what the mode did with them, so it is reported
    // under every toolMode. Suppressing it under 'fast' would put the endpoint back in the position
    // this route was fixed out of: knowing an id does not exist here and saying nothing, so the
    // caller only finds out after dropping 'fast' and resending.
    it("reports an unrecognized id under toolMode 'fast' too", async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        body: { message: 'hi', sessionId: 'sess-1', toolMode: 'fast', tools: ['websearch'] },
      });
      await handler(req, res);
      expect(res._getJSONData().tools).toMatchObject({ toolMode: 'fast', unrecognizedTools: ['websearch'] });
    });

    // The other half of that invariant, and what makes the field's name true: 'fast' discards a
    // RECOGNIZED id, and discarding is not the same fact as not existing. `effectiveTools: []` is
    // what reports the discard; listing web_search as unrecognized would conflate a deliberate
    // mode drop with a typo - the exact ambiguity this route was fixed to remove.
    it("does not call a recognized id unrecognized just because 'fast' dropped it", async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        body: { message: 'hi', sessionId: 'sess-1', toolMode: 'fast', tools: ['web_search', 'websearch'] },
      });
      await handler(req, res);
      expect(res._getJSONData().tools).toEqual({
        toolMode: 'fast',
        effectiveTools: [],
        unrecognizedTools: ['websearch'],
      });
    });

    it('omits unrecognizedTools entirely when every id was recognized', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', tools: ['web_search'] } });
      await handler(req, res);
      expect(res._getJSONData().tools).not.toHaveProperty('unrecognizedTools');
    });

    // Syntactically present but resolving to nothing must read the same as absent.
    it('treats an explicitly empty tools array as no tools named', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', tools: [] } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedBody().tools).toEqual([]);
      expect(invokedBody().enableAgents).toBe(false);
      expect(res._getJSONData().tools).toBeUndefined();
    });

    // `tools` carries no length bound, so an 8000-id payload has to leave this layer bounded on
    // both sides. Asserting the two output sets rather than a wall clock pins the invariant that
    // actually matters (Set membership for the split, Set collapse for both reported lists) and
    // keeps the test independent of runner contention - this suite runs as three parallel CI
    // shards, each with a worker per core.
    it('collapses a large mixed tools payload to the two distinct ids', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const tools = [...Array(4000).fill('web_search'), ...Array(4000).fill('websearch')];
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', tools } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      // The set that reaches the service layer: one copy, not 4000. N copies would reserve N
      // tools' worth of the verbatim history budget and reach the provider as duplicate names.
      expect(invokedBody().tools).toEqual(['web_search']);
      expect(res._getJSONData().tools.unrecognizedTools).toEqual(['websearch']);
    });

    // The echo is the documented way to discover a mistyped id, so it is capped like the log line
    // rather than reflecting an unbounded list of the caller's own bad ids back at them.
    it('caps the reported unrecognized ids at 10 distinct entries', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const tools = Array.from({ length: 25 }, (_, i) => `not_a_tool_${i}`);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', tools } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().tools.unrecognizedTools).toHaveLength(10);
    });

    // A partially-recognized array still counts as intent, narrowed to what survived.
    it('enables tools from the recognized subset when only some ids are known', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        body: { message: 'hi', sessionId: 'sess-1', tools: ['not_a_tool', 'web_search'] },
      });
      await handler(req, res);
      expect(invokedBody().tools).toEqual(['web_search']);
      expect(res._getJSONData().tools).toEqual({
        effectiveTools: ['web_search'],
        unrecognizedTools: ['not_a_tool'],
      });
    });

    // 'fast' contributes no tools from the request, so it drops a named set. It does not
    // guarantee an empty offered set downstream - resolveEnabledTools still auto-offers the
    // knowledge tool when the session has reachable documents.
    it("lets toolMode 'fast' drop an explicit tools array", async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        body: { message: 'hi', sessionId: 'sess-1', toolMode: 'fast', tools: ['web_search'] },
      });
      await handler(req, res);
      expect(invokedBody().tools).toEqual([]);
    });

    // A legacy caller that names tools now gets them on the wire instead of having them
    // dropped, and keeps the full-capability defaults enableTools has always implied.
    it('sends the named tools for a legacy enableTools caller, keeping full capabilities', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        body: { message: 'hi', sessionId: 'sess-1', enableTools: true, tools: ['web_search'] },
      });
      await handler(req, res);
      expect(invokedBody()).toMatchObject({
        tools: ['web_search'],
        enableMementos: true,
        enableAgents: true,
      });
      // The legacy full-capability default no longer includes the retired QuestMaster plan.
      expect(invokedBody()).not.toHaveProperty('enableQuestMaster');
    });

    // The unchanged legacy path (what the voice agent_request portal sends): enableTools with
    // no named set must still leave `tools` off the wire so the service layer resolves it.
    it('sends no tools key at all for enableTools with no named set', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1', enableTools: true } });
      await handler(req, res);
      expect(invokedBody().tools).toBeUndefined();
      expect(res._getJSONData().tools).toBeUndefined();
    });

    // The no-tools default, unchanged.
    it('keeps the tools-disabled default when neither tools, toolMode nor enableTools is sent', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1' } });
      await handler(req, res);
      expect(invokedBody()).toMatchObject({
        tools: [],
        enableMementos: false,
        enableAgents: false,
      });
      expect(res._getJSONData().tools).toBeUndefined();
    });
  });

  // The caller-supplied systemPrompt field (POST /api/chat). Asserted here specifically on the
  // ASYNC (wait: false, default) dispatch path via mockInvoke - a test that only covered wait:true
  // would pass even if the default path silently dropped the field.
  describe('systemPrompt (caller-supplied)', () => {
    const invokedBody = () => (mockInvoke.mock.calls[0][0] as { body: { systemPrompt?: string } }).body;

    it('forwards systemPrompt to ChatCompletionInvoke on the default (async) path', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        body: { message: 'hi', sessionId: 'sess-1', systemPrompt: 'Reply only in haiku.' },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedBody().systemPrompt).toBe('Reply only in haiku.');
    });

    it('omits systemPrompt entirely from the invoked body when not supplied', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'sess-1' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedBody()).not.toHaveProperty('systemPrompt');
    });

    it('rejects a systemPrompt over the 16,000-char cap with 422, not a silent truncation', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        body: { message: 'hi', sessionId: 'sess-1', systemPrompt: 'x'.repeat(16_001) },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('accepts a systemPrompt exactly at the 16,000-char cap', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        body: { message: 'hi', sessionId: 'sess-1', systemPrompt: 'x'.repeat(16_000) },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
    });
  });

  // The bug: with no sessionId, the old getSessionId() fell back to User.lastNotebookId - the
  // notebook the human last opened in the UI - so an API-key script posted into it. An API-key
  // caller (and any newConversation call) must instead get its own notebook and leave that cursor
  // alone. apiKeyAuth's user lookup and the JWT fallback share User.findById, so the fixture
  // carries the open-notebook cursor here.
  describe('session resolution (API key vs JWT vs newConversation)', () => {
    const OPEN_NOTEBOOK = 'open-notebook';

    const withOpenNotebook = () => {
      mockFindById.mockReturnValue(
        Promise.resolve({
          id: 'user-1',
          _id: 'user-1',
          isBanned: false,
          disputePending: false,
          lastNotebookId: OPEN_NOTEBOOK,
        })
      );
    };
    const invokedSessionId = () => (mockInvoke.mock.calls[0][0] as { body: { sessionId?: string } }).body.sessionId;

    it('API key with no sessionId creates a fresh notebook and never touches lastNotebookId', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      withOpenNotebook();
      const { req, res } = fire({ body: { message: 'hi' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedSessionId()).toBe('new-session');
      expect(mockCreateSession).toHaveBeenCalledTimes(1);
      expect(mockCreateSession.mock.calls[0][3]).toEqual({ origin: { channel: 'api', apiKeyId: 'k1' } });
      expect(mockFindByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('newConversation: true from a JWT caller creates a fresh notebook despite an open one', async () => {
      withOpenNotebook();
      const { req, res } = fire({ apiKey: null, body: { message: 'hi', newConversation: true } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedSessionId()).toBe('new-session');
      expect(mockCreateSession).toHaveBeenCalledTimes(1);
      // A JWT newConversation is a web notebook, not an API one.
      expect(mockCreateSession.mock.calls[0][3]).toEqual({ origin: { channel: 'web' } });
      expect(mockFindByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects newConversation together with sessionId (422) before creating anything', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire({
        body: { message: 'hi', sessionId: 'sess-1', newConversation: true },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockCreateSession).not.toHaveBeenCalled();
    });

    it('API key with an explicit sessionId uses it unchanged and creates nothing', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      withOpenNotebook();
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'explicit-sess' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedSessionId()).toBe('explicit-sess');
      expect(mockCreateSession).not.toHaveBeenCalled();
    });

    it('JWT caller with no sessionId still gets the last open notebook, unchanged', async () => {
      withOpenNotebook();
      const { req, res } = fire({ apiKey: null, body: { message: 'hi' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invokedSessionId()).toBe(OPEN_NOTEBOOK);
      expect(mockCreateSession).not.toHaveBeenCalled();
    });

    it('echoes the newly created sessionId on the async ACK', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      withOpenNotebook();
      const { req, res } = fire({ body: { message: 'hi' } });
      await handler(req, res);
      expect(res._getJSONData().sessionId).toBe('new-session');
    });

    it('echoes the resolved sessionId on the wait: true body too', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      withOpenNotebook();
      const { req, res } = fire({ body: { message: 'hi', wait: true } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().sessionId).toBe('new-session');
    });

    it('labels an API-created notebook so a human can spot it in the notebook list', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      withOpenNotebook();
      const { req, res } = fire({ body: { message: 'hi' } });
      await handler(req, res);
      const name = (mockCreateSession.mock.calls[0][1] as { name: string }).name;
      expect(name).toMatch(/^API chat - /);
    });

    // Without the placeholder, the auto-naming worker reads the fresh generated name as a recent
    // user rename and skips naming whenever the turn finishes inside its 10s guard (async turns).
    it.each([
      ['API key', VALID_KEY, { message: 'hi' }],
      ['new conversation', null, { message: 'hi', newConversation: true }],
    ] as const)('marks the generated name as the auto-name placeholder (%s)', async (_label, apiKey, body) => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      withOpenNotebook();
      const { req, res } = fire({ apiKey, body });
      await handler(req, res);
      const params = mockCreateSession.mock.calls[0][1] as { name: string; autoNamePlaceholder?: string };
      expect(params.autoNamePlaceholder).toBe(params.name);
    });

    // A rejected organization must not have already minted a notebook: resolveActiveOrg runs
    // BEFORE session resolution, so a 403/404 leaves no empty "API chat - ..." behind in the list.
    it('does not create a notebook when the requested org is rejected (403)', async () => {
      const orgId = new Types.ObjectId().toHexString();
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      withOpenNotebook();
      mockOrgFindAccessibleById.mockResolvedValue(null); // caller is not a member
      const { req, res } = fire({ body: { message: 'hi', organizationId: orgId } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(mockCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    // invoke rejects a caller-supplied model (unknown/disabled) before it creates the quest; the
    // notebook this request opened must be removed, not left as an orphan in the notebook list.
    it('removes the notebook it opened when invoke rejects the turn', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      withOpenNotebook();
      mockInvoke.mockRejectedValueOnce(new BadRequestError('Invalid model: "gpt-4o-typo" is not available'));
      const { req, res } = fire({ body: { message: 'hi', model: 'gpt-4o-typo' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(mockCreateSession).toHaveBeenCalledTimes(1);
      expect(mockDeleteSession).toHaveBeenCalledWith('new-session');
    });

    // A notebook the caller explicitly targeted is NOT ours to delete when the turn is rejected.
    it('does not delete an explicitly supplied notebook when invoke rejects the turn', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      withOpenNotebook();
      mockInvoke.mockRejectedValueOnce(new BadRequestError('Invalid model: "nope" is not available'));
      const { req, res } = fire({ body: { message: 'hi', sessionId: 'explicit-sess', model: 'nope' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(mockDeleteSession).not.toHaveBeenCalled();
    });
  });
});

describe('POST /api/chat (integration - wait path promptDetails exposure)', () => {
  // What process() leaves on the in-memory quest; the route must surface it only on request.
  const DETAILS = [{ source: 'hardcoded', name: 'date_time_context', tokenCount: 12, wasIncluded: true }];

  beforeEach(() => {
    vi.clearAllMocks();
    mockSystemPromptText.value = undefined;
    mockGetSettingsMap.mockResolvedValue({});
    mockInvoke.mockResolvedValue({
      id: 'quest-2',
      status: 'done',
      type: 'message',
      reply: 'hi',
      replies: ['hi'],
      createdAt: new Date('2026-08-03T00:00:00Z'),
      promptMeta: { context: { systemPromptDetails: DETAILS } },
    });
    mockProcess.mockResolvedValue(undefined);
    mockFindById.mockReturnValue(
      Promise.resolve({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false })
    );
    mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockResolveDefaultChatModel.mockResolvedValue({ model: 'test-default-model' });
    mockIsChatModelUsable.mockReturnValue(true);
    mockValidate.mockResolvedValue({
      isValid: true,
      keyId: 'k1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
  });

  it('returns the per-source breakdown when includePromptDetails is set', async () => {
    const { req, res } = fire({
      body: { message: 'hello', sessionId: 'sess-1', wait: true, includePromptDetails: true },
    });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().promptDetails).toEqual(DETAILS);
  });

  // enableQuestMaster is deprecated and ignored: the in-chat plan is retired, so a legacy caller
  // that still sends it gets an ordinary turn, and nothing about the plan reaches invoke or process.
  it.each([true, false])(
    'runs an ordinary turn for a request that still sends enableQuestMaster (wait=%s)',
    async wait => {
      const { req, res } = fire({
        body: { message: 'hello', sessionId: 'sess-1', wait, enableTools: true, enableQuestMaster: true },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke).toHaveBeenCalledTimes(1);
      const invoked = (mockInvoke.mock.calls[0][0] as { body: Record<string, unknown> }).body;
      expect(invoked).not.toHaveProperty('enableQuestMaster');
      expect(invoked).toMatchObject({ enableMementos: true, enableAgents: true });
      if (wait) {
        const processed = (mockProcess.mock.calls[0][0] as { body: Record<string, unknown> }).body;
        expect(processed).not.toHaveProperty('enableQuestMaster');
        expect(processed).not.toHaveProperty('questMasterStartId');
        expect(processed).not.toHaveProperty('questAdmittedAs');
        expect(processed).not.toHaveProperty('questMaster');
      } else {
        expect(mockProcess).not.toHaveBeenCalled();
      }
    }
  );

  it('does not retry unrelated legacy tools refusals', async () => {
    mockInvoke.mockRejectedValueOnce(new ForbiddenError('Subscription lookup failed'));
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', enableTools: true } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('omits the breakdown without the flag, keeping the response shape unchanged', async () => {
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).not.toHaveProperty('promptDetails');
  });

  it('loads the pipeline before any write, so a failed load leaves no notebook, quest or feature attempt', async () => {
    mockCreateSession.mockResolvedValue({ id: 'new-session' });
    vi.doMock('@bike4mind/server-utils/generationJobs/audioJobWiring', () => {
      throw new Error('pipeline load failed');
    });
    try {
      const { req, res } = fire({ body: { message: 'hello', wait: true } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(500);
    } finally {
      vi.doUnmock('@bike4mind/server-utils/generationJobs/audioJobWiring');
    }
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(recordFeatureOperationAttempt).not.toHaveBeenCalled();
  });

  it('surfaces the error quest fields in the wait: true response', async () => {
    mockInvoke.mockResolvedValue({
      id: 'quest-err',
      status: 'done',
      type: 'error',
      reply: 'You do not have access to this session',
      replies: [],
      createdAt: new Date('2026-08-03T00:00:00Z'),
    });
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({
      id: 'quest-err',
      status: 'done',
      type: 'error',
      response: 'You do not have access to this session',
    });
  });

  it('returns the prompt text when includeSystemPrompt is set', async () => {
    const TEXT = {
      blocks: [{ source: 'hardcoded', name: 'date_time_context', text: 'today', redacted: false, placement: 'system' }],
      sizeCapped: false,
    };
    mockSystemPromptText.value = TEXT;
    const { req, res } = fire({
      body: { message: 'hello', sessionId: 'sess-1', wait: true, includeSystemPrompt: true },
    });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().promptText).toEqual(TEXT);
  });

  it('sends a wait reply the contract declares in full, with every optional field present', async () => {
    mockSystemPromptText.value = {
      blocks: [{ source: 'hardcoded', name: 'date_time_context', text: 'today', redacted: false, placement: 'system' }],
      sizeCapped: false,
    };
    const warn = vi.spyOn(Logger.resetMetadata(), 'warn');
    const { req, res } = fire({
      body: {
        message: 'hello',
        sessionId: 'sess-1',
        wait: true,
        includeSystemPrompt: true,
        includePromptDetails: true,
      },
    });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(warn.mock.calls.filter(([message]) => String(message).startsWith('[contract]'))).toEqual([]);
  });

  it('omits the prompt text without the flag, so the text is never returned unasked', async () => {
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).not.toHaveProperty('promptText');
  });

  it('passes includeSystemPrompt through to process, which is what gates building the text', async () => {
    const { req, res } = fire({
      body: { message: 'hello', sessionId: 'sess-1', wait: true, includeSystemPrompt: true },
    });
    await handler(req, res);
    expect(mockProcess).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ includeSystemPrompt: true }) })
    );
  });

  it('registers the custom connector host on the inline process options, matching the queued path', async () => {
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    const before = Date.now();
    await handler(req, res);
    expect(processCtorOptions.value?.customMcp).toBe(fakeCustomMcpHost);
    expect(processCtorOptions.value?.customMcpDeadline).toBeGreaterThanOrEqual(before + waitTurnLimits.budgetMs);
    expect(processCtorOptions.value?.customMcpDeadline).toBeLessThanOrEqual(Date.now() + waitTurnLimits.budgetMs);
  });

  it('hands process() an apiKey origin and the key id, matching what the async path stores', async () => {
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    expect(mockProcess).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ authOrigin: 'apiKey', apiKeyId: 'k1' }) })
    );
  });

  it('hands process() a session origin and no key id for a JWT/browser caller', async () => {
    const { req, res } = fire({ apiKey: null, body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    const { body } = mockProcess.mock.calls[0][0] as { body: { authOrigin?: string; apiKeyId?: string } };
    expect(body.authOrigin).toBe('session');
    expect(body.apiKeyId).toBeUndefined();
  });

  describe('toolPayloads (structured tool output for programmatic callers)', () => {
    const PROBLEM = { name: 'shop', jobs: [], machines: [] };
    // Models what ToolBuilder does for real: it pushes onto the in-memory quest while
    // process() runs, and the route reads that same object back.
    const processEmitting = (effects: unknown[]) =>
      mockProcess.mockImplementation(
        async ({ prefetchedQuest }: { prefetchedQuest: { uiSideEffects?: unknown[] } }) => {
          prefetchedQuest.uiSideEffects = effects;
        }
      );

    it('returns the structured payload ALONGSIDE the unchanged prose reply', async () => {
      processEmitting([{ type: 'populateProblem', payload: PROBLEM }]);
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const bodyOut = res._getJSONData();
      expect(bodyOut.response).toBe('hi');
      expect(bodyOut.responses).toEqual(['hi']);
      expect(bodyOut.toolPayloads).toEqual([{ type: 'populateProblem', payload: PROBLEM }]);
    });

    it('returns an empty array when the turn fired no structured tool', async () => {
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expect(res._getJSONData().toolPayloads).toEqual([]);
    });

    it('needs no opt-in flag, unlike promptDetails/promptText', async () => {
      processEmitting([{ type: 'populateProblem', payload: PROBLEM }]);
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expect(res._getJSONData()).not.toHaveProperty('promptDetails');
      expect(res._getJSONData().toolPayloads).toHaveLength(1);
    });
  });

  it('derives response from the streamed slots, since a successful turn leaves the scalar reply null', async () => {
    // Models ChatCompletionProcess's success path: it nulls `reply` at turn start and streams
    // only into `replies[]`, here a tool-using turn with a thinking-only slot.
    const replies = ['<think>plan</think>', 'Answer part 1', ' part 2'];
    mockProcess.mockImplementation(async ({ prefetchedQuest }: { prefetchedQuest: Record<string, unknown> }) => {
      prefetchedQuest.reply = null;
      prefetchedQuest.replies = replies;
    });
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    const body = res._getJSONData();
    expect(body.response).toBe('Answer part 1 part 2');
    expect(body.responses).toEqual(replies);
  });

  it('accepts promptMode: raw at the HTTP boundary', async () => {
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', promptMode: 'raw' } });
    await handler(req, res);
    expect(res._getStatusCode()).toBeGreaterThanOrEqual(200);
    expect(res._getStatusCode()).toBeLessThan(300);
  });

  it('rejects an unknown promptMode with 422 and a named field, not a 5xx', async () => {
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', promptMode: 'nonsense' } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(422);
  });

  describe('output-budget exhaustion on wait: true', () => {
    let errorSpy: ReturnType<typeof vi.spyOn>;
    let warnSpy: ReturnType<typeof vi.spyOn>;
    // Models ChatCompletionProcess: the quest is settled as an error and the failure is left on
    // the instance rather than thrown.
    const processExhaustingBudget = () =>
      mockProcess.mockImplementation(async () => {
        mockTerminalError.value = new Error('output budget was exhausted');
      });
    beforeEach(() => {
      // req.logger is built per request by the logging middleware, so spy on the class.
      errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      mockTerminalError.value = undefined;
      mockErrorChargeNotice.value = undefined;
      vi.restoreAllMocks();
    });

    it('answers 422 output_budget_exhausted when the caller set max_tokens', async () => {
      processExhaustingBudget();
      const { req, res } = fire({
        body: { message: 'hello', sessionId: 'sess-1', wait: true, model: 'deepseek-flash', max_tokens: 256 },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData()).toMatchObject({ errorCode: 'output_budget_exhausted', quest_id: expect.any(String) });
    });

    it.each([{ max_tokens: 256 }, {}])('says so when the turn was charged: %o', async params => {
      processExhaustingBudget();
      mockErrorChargeNotice.value = 'This turn used 40 credits.';
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true, ...params } });
      await handler(req, res);
      expect(JSON.stringify(res._getJSONData())).toContain('before it could answer');
      expect(JSON.stringify(res._getJSONData())).toContain('This turn used 40 credits.');
    });

    it('answers 502 when the server chose the budget', async () => {
      processExhaustingBudget();
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(502);
      const body = res._getJSONData();
      expect(body).toMatchObject({ quest_id: expect.any(String) });
      expect(body).not.toHaveProperty('errorCode');
      // The 502 is an expected, classified failure: logged at warn so it does not trip the error alert.
      expect(errorSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
    });
  });

  describe('credit-exhaustion classifier', () => {
    // Models ChatCompletionProcess's real error path: it mutates the in-memory quest with
    // reply/type/errorCode rather than throwing, so the route always sees status 200.
    const processErroringWith = (errorCode: 'insufficient_credits' | 'spend_cap_exceeded') =>
      mockProcess.mockImplementation(async ({ prefetchedQuest }: { prefetchedQuest: Record<string, unknown> }) => {
        prefetchedQuest.reply = "You're out of credits. This request needs about 10 credits, but only 2 are available.";
        prefetchedQuest.replies = [prefetchedQuest.reply as string];
        prefetchedQuest.type = 'error';
        prefetchedQuest.errorCode = errorCode;
        prefetchedQuest.status = 'done';
      });

    it('still returns 200 on credit exhaustion (documented async-quest behaviour, not a silent failure)', async () => {
      processErroringWith('insufficient_credits');
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
    });

    it('carries type: "error" and errorCode: "insufficient_credits" alongside the credit-copy reply', async () => {
      processErroringWith('insufficient_credits');
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      const body = res._getJSONData();
      expect(body.response).toMatch(/out of credits/i);
      expect(body.type).toBe('error');
      expect(body.errorCode).toBe('insufficient_credits');
    });

    // This endpoint's process path does not itself raise spend_cap_exceeded today (its only
    // throw site is embedRoute's pre-flight 422, outside this try/catch) - this test only
    // confirms the pass-through is not hardcoded to insufficient_credits.
    it('passes through errorCode: "spend_cap_exceeded" the same way, if the quest ever carried it', async () => {
      processErroringWith('spend_cap_exceeded');
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expect(res._getJSONData().errorCode).toBe('spend_cap_exceeded');
    });

    it('is a failure with no errorCode at all - never read its absence as success', async () => {
      mockProcess.mockImplementation(async ({ prefetchedQuest }: { prefetchedQuest: Record<string, unknown> }) => {
        prefetchedQuest.reply = 'The provider timed out.';
        prefetchedQuest.replies = [prefetchedQuest.reply as string];
        prefetchedQuest.type = 'error';
        prefetchedQuest.status = 'done';
      });
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      const body = res._getJSONData();
      expect(body.type).toBe('error');
      expect(body).not.toHaveProperty('errorCode');
    });

    it('carries type unconditionally on a real answer, matching the polled quest, and omits errorCode', async () => {
      // The quest carries a stale `insufficient_credits` from a prior failed attempt: the
      // ChatCompletionInvoke retry clears it, but this is the negative control for the gate
      // itself, so the fixture models the state where it did not. Without `type === 'error'`
      // gating the field, this answer would report a billing failure. The default mockProcess
      // never sets errorCode, so the assertion below passes with or without the gate - which is
      // why the stale code has to be planted. Mirrors the poller's equivalent in
      // pages/api/quests/[id]/__tests__/index.integration.test.ts.
      mockProcess.mockImplementation(async ({ prefetchedQuest }: { prefetchedQuest: Record<string, unknown> }) => {
        prefetchedQuest.reply = 'Here is your answer.';
        prefetchedQuest.replies = [prefetchedQuest.reply as string];
        prefetchedQuest.type = 'message';
        prefetchedQuest.errorCode = 'insufficient_credits';
        prefetchedQuest.status = 'done';
      });
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      const body = res._getJSONData();
      // Same field, same value GET /api/quests/{id} returns for a successful quest
      // (see the quests/[id] integration suite) - a caller uses one branch for both surfaces.
      expect(body.type).toBe('message');
      expect(body).not.toHaveProperty('errorCode');
    });
  });

  describe('over the wait=true deadline', () => {
    type ProcessArgs = { prefetchedQuest: Record<string, unknown>; abortSignal: AbortSignal };

    beforeEach(() => {
      waitTurnLimits.budgetMs = 0;
      waitTurnLimits.windDownMs = 20;
      mockSettleIfUnfinished.mockResolvedValue(true);
      // The invoke-created row the deadline path reads in production, before anything streamed.
      mockQuestFindById.mockResolvedValue({ id: 'quest-2', status: 'running', reply: '', replies: [] });
      mockReleaseReservedCredits.mockResolvedValue(undefined);
      mockSendStatusUpdate.mockReset().mockResolvedValue(undefined);
      // A turn still mid-flight when the deadline fires: nothing streamed yet.
      mockInvoke.mockResolvedValue({
        id: 'quest-2',
        status: 'running',
        type: 'message',
        reply: '',
        replies: [],
        createdAt: new Date('2026-08-03T00:00:00Z'),
      });
    });
    afterEach(() => {
      waitTurnLimits.budgetMs = 45_000;
      waitTurnLimits.windDownMs = 7_000;
    });

    const expectTimeoutResponse = (res: { _getStatusCode(): number; _getJSONData(): Record<string, unknown> }) => {
      expect(res._getStatusCode()).toBe(504);
      expect(res._getJSONData()).toMatchObject({
        errorCode: 'request_timeout',
        quest_id: 'quest-2',
        // So a caller that sent no sessionId can continue the notebook it just opened.
        sessionId: 'sess-1',
      });
      expect(res._getJSONData().error).toEqual(expect.any(String));
    };

    it('aborts a turn that honours the signal, settles it as timed out keeping what streamed, and answers 504', async () => {
      // Models process()'s caller-abort path: it refunds or reconciles its own reservation and
      // returns without writing the quest, leaving the partial reply in memory for the route.
      mockProcess.mockImplementation(
        ({ prefetchedQuest, abortSignal }: ProcessArgs) =>
          new Promise<void>(resolve => {
            prefetchedQuest.reply = 'Partial answer';
            prefetchedQuest.replies = ['Partial answer'];
            abortSignal.addEventListener('abort', () => resolve());
          })
      );
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expectTimeoutResponse(res);
      expect(mockSendStatusUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'done' }),
        null,
        expect.anything()
      );
      expect(mockReleaseReservedCredits).not.toHaveBeenCalled();
      expect(mockSettleIfUnfinished).toHaveBeenCalledWith(
        'quest-2',
        expect.objectContaining({
          status: 'done',
          finishReason: 'timeout',
          reply: expect.stringContaining('Partial answer'),
        })
      );
    });

    it('keeps text streamed after the last heartbeat, which lives only in memory', async () => {
      // The heartbeat writes the row every ~10s, so text that streamed since then is not in it;
      // the settle must write the in-memory copy rather than that stale snapshot.
      mockQuestFindById.mockResolvedValue({ id: 'quest-2', status: 'running', reply: 'Part', replies: ['Part'] });
      mockProcess.mockImplementation(
        ({ prefetchedQuest, abortSignal }: ProcessArgs) =>
          new Promise<void>(resolve => {
            prefetchedQuest.reply = 'Partial answer with a tail';
            prefetchedQuest.replies = ['Partial answer', ' with a tail'];
            abortSignal.addEventListener('abort', () => resolve());
          })
      );
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expectTimeoutResponse(res);
      expect(mockSettleIfUnfinished).toHaveBeenCalledWith(
        'quest-2',
        expect.objectContaining({
          status: 'done',
          finishReason: 'timeout',
          reply: expect.stringContaining('with a tail'),
        })
      );
    });

    it('settles a turn that ignores the abort as timed out and refunds its reservation itself', async () => {
      mockProcess.mockImplementation(() => new Promise<never>(() => {}));
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expectTimeoutResponse(res);
      expect(mockReleaseReservedCredits).toHaveBeenCalledWith('quest-2', expect.anything(), 'abandoned');
      expect(mockSendStatusUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'done' }),
        null,
        expect.anything()
      );
      // TIMED_OUT_RUN on an empty quest: terminal error, so questTimeoutSweep has nothing to recover.
      expect(mockSettleIfUnfinished).toHaveBeenCalledWith(
        'quest-2',
        expect.objectContaining({ status: 'done', type: 'error', reply: expect.stringMatching(/timed out/i) })
      );
    });

    it('does not push a terminal state when the settle lost the race to another writer', async () => {
      mockSettleIfUnfinished.mockResolvedValue(false);
      mockProcess.mockImplementation(() => new Promise<never>(() => {}));
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expectTimeoutResponse(res);
      expect(mockSendStatusUpdate).not.toHaveBeenCalled();
    });

    it('answers 200 with the full reply when the turn finished before the deadline abort landed', async () => {
      mockProcess.mockImplementation(
        ({ prefetchedQuest, abortSignal }: ProcessArgs) =>
          new Promise<void>(resolve => {
            prefetchedQuest.status = 'done';
            prefetchedQuest.reply = 'Full answer';
            prefetchedQuest.replies = ['Full answer'];
            abortSignal.addEventListener('abort', () => resolve());
          })
      );
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toMatchObject({ response: 'Full answer' });
      expect(mockSettleIfUnfinished).toHaveBeenCalledWith(
        'quest-2',
        expect.objectContaining({ status: 'done', reply: 'Full answer' })
      );
      expect(mockSettleIfUnfinished.mock.calls[0][1]).not.toHaveProperty('finishReason');
      expect(mockReleaseReservedCredits).not.toHaveBeenCalled();
    });

    it('leaves a turn that finishes inside the budget untouched', async () => {
      waitTurnLimits.budgetMs = 45_000;
      mockProcess.mockImplementation(async ({ prefetchedQuest }: ProcessArgs) => {
        prefetchedQuest.status = 'done';
        prefetchedQuest.reply = 'hi';
      });
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockSettleIfUnfinished).not.toHaveBeenCalled();
      expect(mockReleaseReservedCredits).not.toHaveBeenCalled();
    });

    it('settles from the persisted row, so memory-only content cannot leave a done row with nothing to show', async () => {
      // A tool result landed in the in-memory quest after the last save, and the abort fenced every
      // later save, so the row the user will actually read has none of it.
      mockQuestFindById.mockResolvedValue({ id: 'quest-2', status: 'running', reply: '', replies: [] });
      mockProcess.mockImplementation(
        ({ prefetchedQuest, abortSignal }: ProcessArgs) =>
          new Promise<void>(resolve => {
            prefetchedQuest.toolResults = [{ content: 'tool output' }];
            abortSignal.addEventListener('abort', () => resolve());
          })
      );
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      await handler(req, res);
      expectTimeoutResponse(res);
      expect(mockSettleIfUnfinished).toHaveBeenCalledWith(
        'quest-2',
        expect.objectContaining({ status: 'done', type: 'error', reply: expect.stringMatching(/timed out/i) })
      );
    });
  });
});

describe('POST /api/chat (integration - untrusted owner quotas)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettingsMap.mockResolvedValue({});
    mockInvoke.mockResolvedValue({ id: 'quest-3', status: 'done', type: 'message', reply: 'hi', replies: ['hi'] });
    mockProcess.mockResolvedValue(undefined);
    mockFindById.mockReturnValue(
      Promise.resolve({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false })
    );
    mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockResolveUserRateLimitPerMin.mockResolvedValue(60);
    mockTryIncrement.mockResolvedValue({ success: true, expiresAt: new Date(Date.now() + 60_000) });
    mockCreateSession.mockResolvedValue({ id: 'new-session' });
    mockResolveDefaultChatModel.mockResolvedValue({ model: 'test-default-model' });
    mockIsChatModelUsable.mockReturnValue(true);
    mockQuotaRelease.mockResolvedValue(undefined);
    mockAdmitApiKeyCompletion.mockResolvedValue({ release: mockQuotaRelease });
    validateWithScopes([ApiKeyScope.AI_CHAT]);
  });

  it('admits a queued API-key turn without holding a concurrency slot', async () => {
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockAdmitApiKeyCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: expect.objectContaining({ id: 'user-1' }),
        ownerUntrusted: true,
        holdSlot: false,
      })
    );
    expect(mockQuotaRelease).toHaveBeenCalled();
  });

  it('preserves admin owner trust after a non-admin key withholds the role', async () => {
    mockFindById.mockResolvedValue({
      id: 'user-1',
      _id: 'user-1',
      isAdmin: true,
      emailVerified: false,
      createdAt: new Date(),
      isBanned: false,
      disputePending: false,
    });
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockAdmitApiKeyCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: expect.objectContaining({ isAdmin: false }),
        ownerUntrusted: false,
      })
    );
  });

  it('holds a slot for a blocking turn and frees it once the turn has answered', async () => {
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockAdmitApiKeyCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ ownerUntrusted: true, holdSlot: true })
    );
    expect(mockQuotaRelease).toHaveBeenCalled();
  });

  it('frees the slot when the turn fails', async () => {
    mockProcess.mockRejectedValue(new Error('provider down'));
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(500);
    expect(mockQuotaRelease).toHaveBeenCalled();
  });

  it('holds the slot after the client disconnects until the turn settles, then frees it', async () => {
    let finishTurn: () => void = () => {};
    mockProcess.mockImplementation(() => new Promise<void>(resolve => (finishTurn = resolve)));
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    const pending = handler(req, res);
    await vi.waitFor(() => expect(mockProcess).toHaveBeenCalled());

    res.emit('close');
    expect(mockQuotaRelease).not.toHaveBeenCalled();

    finishTurn();
    await pending;
    expect(mockQuotaRelease).toHaveBeenCalledTimes(1);
  });

  it.each(['resolve', 'reject'] as const)(
    'keeps a stuck provider slot until the underlying process %ss',
    async settlement => {
      waitTurnLimits.budgetMs = 0;
      waitTurnLimits.windDownMs = 1;
      let finishTurn: () => void = () => {};
      mockProcess.mockImplementation(
        () =>
          new Promise<void>((resolve, reject) => {
            finishTurn = () => {
              if (settlement === 'reject') reject(new Error('provider stopped late'));
              else resolve();
            };
          })
      );
      mockInvoke.mockResolvedValue({ id: 'quest-3', status: 'running', reply: '', replies: [] });
      mockQuestFindById.mockResolvedValue({ id: 'quest-3', status: 'running', reply: '', replies: [] });
      mockSettleIfUnfinished.mockResolvedValue(true);
      const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
      try {
        await handler(req, res);
        expect(res._getStatusCode()).toBe(504);
        expect(mockQuotaRelease).not.toHaveBeenCalled();

        finishTurn();
        await vi.waitFor(() => expect(mockQuotaRelease).toHaveBeenCalledTimes(1));
      } finally {
        finishTurn();
        waitTurnLimits.budgetMs = 45_000;
        waitTurnLimits.windDownMs = 7_000;
      }
    }
  );

  it('frees the slot when setup fails before the provider starts', async () => {
    mockInvoke.mockRejectedValue(new Error('invoke failed'));
    const { req, res } = fire({ body: { message: 'hello', sessionId: 'sess-1', wait: true } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(500);
    expect(mockProcess).not.toHaveBeenCalled();
    expect(mockQuotaRelease).toHaveBeenCalledTimes(1);
  });

  it('refuses an over-quota turn with a 429 and its errorCode before opening a notebook', async () => {
    mockAdmitApiKeyCompletion.mockRejectedValue(
      new TooManyRequestsError('Token rate limit exceeded', { errorCode: 'token_rate_limit_exceeded', retryAfter: 9 })
    );
    const { req, res } = fire({ body: { message: 'hello' } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getJSONData()).toMatchObject({ errorCode: 'token_rate_limit_exceeded' });
    expect(res._getHeaders()['retry-after']).toBe('9');
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('does not apply them to a JWT session', async () => {
    const { req, res } = fire({ apiKey: null, bearer: 'jwt' });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockAdmitApiKeyCompletion).not.toHaveBeenCalled();
  });
});

describe('hosted sendChatMessage handler (same chat turn chain, no deprecation headers)', () => {
  const MCP_KEY = { explicitScopeOnly: true };
  type Route = (req: unknown, res: unknown) => Promise<void>;

  async function loadHosted() {
    return (await import('@server/mcp/hosted/sendChatMessageRoute')).default as Route;
  }

  async function run(route: Route, body: Record<string, unknown>, hosted: boolean) {
    validateWithScopes([ApiKeyScope.AI_CHAT], MCP_KEY);
    const { req, res } = fire({ body });
    if (hosted) markInProcessDispatch(req);
    await route(req, res);
    return res;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindActiveFreeze.mockResolvedValue(null);
    mockGetSettingsMap.mockResolvedValue({});
    mockInvoke.mockResolvedValue({ id: 'quest-1', status: 'queued' });
    mockFindById.mockReturnValue(
      Promise.resolve({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false })
    );
    mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockResolveUserRateLimitPerMin.mockResolvedValue(60);
    mockTryIncrement.mockResolvedValue({ success: true, expiresAt: new Date(Date.now() + 60_000) });
    mockCreateSession.mockResolvedValue({ id: 'new-session' });
    mockFindByIdAndUpdate.mockResolvedValue(undefined);
    mockResolveDefaultChatModel.mockImplementation(
      async ({ configuredModel }: { configuredModel?: string | null }) => ({
        model: configuredModel || 'test-default-model',
      })
    );
    mockIsChatModelUsable.mockReturnValue(true);
  });

  it('queues a new conversation with the same ack as the pages route, minus the deprecation headers', async () => {
    const hosted = await run(await loadHosted(), { message: 'hello' }, true);
    const pages = await run(handler as Route, { message: 'hello' }, true);
    expect(hosted._getStatusCode()).toBe(200);
    expect(hosted._getJSONData()).toMatchObject({ id: 'quest-1', message_received: true });
    expect(hosted._getStatusCode()).toBe(pages._getStatusCode());
    const { timestamp: _a, ...hostedAck } = hosted._getJSONData();
    const { timestamp: _b, ...pagesAck } = pages._getJSONData();
    expect(hostedAck).toEqual(pagesAck);
    for (const name of ['Deprecation', 'Sunset', 'Link']) {
      expect(hosted.getHeader(name)).toBeUndefined();
      expect(pages.getHeader(name)).toBeDefined();
    }
  });

  it('runs a turn in a notebook the caller owns', async () => {
    mockSessionFindById.mockResolvedValue({ id: 'sess-1', userId: 'user-1' });
    const res = await run(await loadHosted(), { message: 'hello', sessionId: 'sess-1' }, true);
    expect(res._getStatusCode()).toBe(200);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it("refuses another user's notebook with notebook_not_owned before invoking", async () => {
    mockSessionFindById.mockResolvedValue({ id: 'sess-1', userId: 'someone-else' });
    const res = await run(await loadHosted(), { message: 'hello', sessionId: 'sess-1' }, true);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().errorCode).toBe('notebook_not_owned');
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});
