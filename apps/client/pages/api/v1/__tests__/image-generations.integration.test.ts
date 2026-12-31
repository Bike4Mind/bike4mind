// @vitest-environment node
/**
 * Integration test for POST /api/v1/image-generations (and its legacy alias
 * /api/ai/generate-image).
 *
 * Drives the real next-connect chain `nextRouteForContract` assembles (see quests/[id]
 * and events integration tests for the rationale) to prove `generateImageContract`
 * reaches `apiKeyAuth` and body validation: a key lacking `ai:generate` is rejected 403
 * and a malformed body 422, both before any billable generation is enqueued; a key
 * holding the scope, and JWT callers, pass through.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';
import { Logger } from '@bike4mind/observability';

const {
  mockValidate,
  mockUserFindById,
  mockRateLimit,
  mockGetOrCreateSession,
  mockInvoke,
  mockResolveImagePrompt,
  mockGetRecentHistory,
  mockAssertUrlAllowed,
  mockFindCallbackSigningSecret,
  mockArmCallback,
  mockFindCallbackById,
  mockClaimCallbackDispatch,
  mockOrgFindById,
  mockOrgFindAccessibleById,
  mockRunFindById,
} = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockUserFindById: vi.fn(),
  mockRateLimit: vi.fn(),
  mockGetOrCreateSession: vi.fn(),
  mockInvoke: vi.fn(),
  mockResolveImagePrompt: vi.fn(),
  mockGetRecentHistory: vi.fn(),
  mockAssertUrlAllowed: vi.fn(),
  mockFindCallbackSigningSecret: vi.fn(),
  mockArmCallback: vi.fn(),
  mockFindCallbackById: vi.fn(),
  mockClaimCallbackDispatch: vi.fn(),
  mockOrgFindById: vi.fn(),
  mockOrgFindAccessibleById: vi.fn(),
  mockRunFindById: vi.fn(),
}));

const RATE_LIMIT_HEADERS = {
  'X-RateLimit-Limit-Minute': '60',
  'X-RateLimit-Remaining-Minute': '59',
  'X-RateLimit-Reset-Minute': '0',
  'X-RateLimit-Limit-Day': '1000',
  'X-RateLimit-Remaining-Day': '999',
  'X-RateLimit-Reset-Day': '0',
};

const mockDailyLimit = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', async orig => ({
  ...(await orig<typeof import('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit')>()),
  checkFreeTierFeatureDailyLimit: mockDailyLimit,
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  // Keep the real (pure) extractApiKeyFromHeaders - apiKeyAuth imports it now; only
  // checkApiKeyRateLimit is stubbed.
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockRateLimit(...a),
}));
// Spy on the redaction call itself: the contract response boundary strips owner-only quest
// fields for every caller outside production, so the response body cannot prove the wiring.
vi.mock('@bike4mind/common', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    redactChatMessageForViewer: vi.fn(actual.redactChatMessageForViewer as (...a: unknown[]) => unknown),
  };
});

vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));

vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));

vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockUserFindById(...a) }),
    questRepository: {
      ...(actual.questRepository as object),
      getMostRecentChatHistory: (...a: unknown[]) => mockGetRecentHistory(...a),
      armCallback: (...a: unknown[]) => mockArmCallback(...a),
      findCallbackById: (...a: unknown[]) => mockFindCallbackById(...a),
      // Short-circuits dispatchQuestCallback (called from armGenerationCallback) so it never
      // reaches SQS/sst - dispatch mechanics are covered by dispatchQuestCallback.test.ts.
      claimCallbackDispatch: (...a: unknown[]) => mockClaimCallbackDispatch(...a),
    },
    completionRunRepository: {
      ...(actual.completionRunRepository as object),
      findById: (...a: unknown[]) => mockRunFindById(...a),
    },
    userApiKeyRepository: {
      ...(actual.userApiKeyRepository as object),
      findCallbackSigningSecret: (...a: unknown[]) => mockFindCallbackSigningSecret(...a),
    },
    organizationRepository: {
      ...(actual.organizationRepository as object),
      findById: (...a: unknown[]) => mockOrgFindById(...a),
      findMembershipOrgIds: async () => ['c'.repeat(24), 'd'.repeat(24)],
      shareable: {
        ...((actual.organizationRepository as { shareable?: object })?.shareable ?? {}),
        findAccessibleById: (...a: unknown[]) => mockOrgFindAccessibleById(...a),
      },
    },
  };
});
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/content/QuestModel', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    questRepository: {
      ...(actual.questRepository as object),
      getMostRecentChatHistory: (...a: unknown[]) => mockGetRecentHistory(...a),
      armCallback: (...a: unknown[]) => mockArmCallback(...a),
      findCallbackById: (...a: unknown[]) => mockFindCallbackById(...a),
      // Short-circuits dispatchQuestCallback (called from armGenerationCallback) so it never
      // reaches SQS/sst - dispatch mechanics are covered by dispatchQuestCallback.test.ts.
      claimCallbackDispatch: (...a: unknown[]) => mockClaimCallbackDispatch(...a),
    },
  };
});
vi.mock('@bike4mind/database/models/billing/CompletionRunModel', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    completionRunRepository: {
      ...(actual.completionRunRepository as object),
      findById: (...a: unknown[]) => mockRunFindById(...a),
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
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockUserFindById(...a) }),
  };
});
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    userApiKeyRepository: {
      ...(actual.userApiKeyRepository as object),
      findCallbackSigningSecret: (...a: unknown[]) => mockFindCallbackSigningSecret(...a),
    },
  };
});
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    organizationRepository: {
      ...(actual.organizationRepository as object),
      findById: (...a: unknown[]) => mockOrgFindById(...a),
      findMembershipOrgIds: async () => ['c'.repeat(24), 'd'.repeat(24)],
      shareable: {
        ...((actual.organizationRepository as { shareable?: object })?.shareable ?? {}),
        findAccessibleById: (...a: unknown[]) => mockOrgFindAccessibleById(...a),
      },
    },
  };
});

const mockGetGenerationCallbackQueueUrl = vi.fn(
  () => 'https://sqs.example.com/generationCallbackQueue' as string | undefined
);
vi.mock('@bike4mind/server-utils/generationCallback/dispatchQuestCallback', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  getGenerationCallbackQueueUrl: () => mockGetGenerationCallbackQueueUrl(),
}));

vi.mock('@bike4mind/server-utils/utils/ssrfProtection', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  assertUrlAllowed: (...a: unknown[]) => mockAssertUrlAllowed(...a),
}));

const mockCheckDailyCap = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/freeTierDailyCapGate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkFreeTierDailySpendCap: (...a: unknown[]) => mockCheckDailyCap(...a),
}));

vi.mock('@bike4mind/server-utils/managers/sessionManager', () => ({
  getOrCreateSession: (...a: unknown[]) => mockGetOrCreateSession(...a),
}));

vi.mock('@bike4mind/server-utils/imageGenerations/imageGeneration', () => ({
  getImageGeneration: () => ({ invoke: (...a: unknown[]) => mockInvoke(...a) }),
}));

vi.mock('@server/utils/resolveImagePrompt', () => ({
  resolveImagePrompt: (...a: unknown[]) => mockResolveImagePrompt(...a),
  HISTORY_LOOKBACK: 10,
}));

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

import handler from '../image-generations';
import legacyHandler from '../../ai/generate-image';
import { questRepository } from '@bike4mind/database';
import { ImageGenerationService } from '@bike4mind/services/llm';
import {
  ApiKeyScope,
  ApiKeyStatus,
  CreditHolderType,
  GenerateImageResponseSchema,
  MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
  redactChatMessageForViewer,
  TooManyRequestsError,
} from '@bike4mind/common';
import { ForbiddenError } from '@bike4mind/utils';

const VALID_KEY = 'sk-test-valid-key';
const USER = { id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false };
const HOME_ORG = 'c'.repeat(24);

function fire({
  apiKey = VALID_KEY as string | null,
  body = { prompt: 'a red bicycle on a white background', model: 'gpt-image-1' } as Record<string, unknown>,
}: { apiKey?: string | null; body?: Record<string, unknown> } = {}) {
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: '/api/v1/image-generations',
      body,
      headers: { ...(apiKey ? { 'x-api-key': apiKey } : {}) },
    },
    { eventEmitter: EventEmitter }
  );
  // any: node-mocks-http mocks aren't structurally the Express Request/Response types.
  return { req: req as any, res: res as any };
}

function validateWithScopes(
  scopes: ApiKeyScope[] | string[],
  billing: { billingOwnerType?: CreditHolderType; organizationId?: string } = {}
) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: 'user-1',
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    ...billing,
  });
}

describe('POST /api/v1/image-generations (integration - contract auth + validation)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFindById.mockResolvedValue(USER);
    mockOrgFindById.mockImplementation(async (id: string) => ({ id, userId: 'owner', users: [{ userId: 'user-1' }] }));
    mockOrgFindAccessibleById.mockImplementation(async (_user: unknown, id: string) =>
      id === HOME_ORG ? { id } : null
    );
    mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockGetRecentHistory.mockResolvedValue([]);
    mockResolveImagePrompt.mockResolvedValue({ rewrittenPrompt: 'a red bicycle', intent: 'fresh' });
    mockGetOrCreateSession.mockResolvedValue({
      sessionId: 'sess-1',
      asyncPromises: [],
      session: { id: 'sess-1' },
    });
    mockInvoke.mockResolvedValue({ id: 'quest-1', sessionId: 'sess-1', type: 'message' });
    mockAssertUrlAllowed.mockResolvedValue(undefined);
    mockFindCallbackSigningSecret.mockResolvedValue(null);
    mockClaimCallbackDispatch.mockResolvedValue(null);
    mockArmCallback.mockResolvedValue(undefined);
    mockFindCallbackById.mockResolvedValue(null);
  });

  it('refuses a caller over the free-tier daily cap (429) before creating a session or enqueuing the render', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    mockCheckDailyCap.mockRejectedValueOnce(
      new TooManyRequestsError('limit', { errorCode: 'daily_free_limit_reached', retryAfter: 60 })
    );
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(429);
    expect(res.getHeader('Retry-After')).toBe('60');
    expect(res._getJSONData()).toMatchObject({ errorCode: 'daily_free_limit_reached' });
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('checks the daily cap against the organization the render bills', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE], {
      billingOwnerType: CreditHolderType.Organization,
      organizationId: HOME_ORG,
    });
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockCheckDailyCap).toHaveBeenCalledWith(expect.objectContaining({ billingOrganizationId: HOME_ORG }));
  });

  it.each([true, false])(
    'threads a fresh server resolver intent for API-key auth=%s without changing image billing',
    async useKey => {
      validateWithScopes([ApiKeyScope.AI_GENERATE], {
        billingOwnerType: CreditHolderType.Organization,
        organizationId: HOME_ORG,
      });
      const options = { apiKey: useKey ? VALID_KEY : null };
      const first = fire(options);
      await handler(first.req, first.res);
      const a = mockResolveImagePrompt.mock.calls[0][0];
      const second = fire(options);
      await handler(second.req, second.res);
      const b = mockResolveImagePrompt.mock.calls[1][0];
      expect(first.res._getStatusCode()).toBe(200);
      expect(second.res._getStatusCode()).toBe(200);
      expect(a).toMatchObject({
        endUserId: useKey ? USER.id : JWT_USER.id,
        execution: { id: expect.any(String), stage: expect.any(String) },
      });
      expect(a.execution.id).not.toBe(b.execution.id);
      expect(mockInvoke.mock.calls[0][0].body.organizationId).toBe(useKey ? HOME_ORG : null);
    }
  );

  it.each(['settlement_failed', 'unresolved_persistence_failed', 'recovery_pending'])(
    'does not enqueue or charge the image after resolver %s',
    async reason => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      mockResolveImagePrompt.mockRejectedValueOnce(
        Object.assign(new Error('Image prompt accounting failed'), { reason })
      );
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(500);
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockArmCallback).not.toHaveBeenCalled();
    }
  );

  it('rejects a key lacking ai:generate (403) before enqueuing generation', async () => {
    validateWithScopes([ApiKeyScope.READ_FILES]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().error).toMatch(/insufficient/i);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('accepts a key with ai:generate (200) and enqueues generation', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ quest: { id: 'quest-1' } });
    expect(GenerateImageResponseSchema.safeParse(res._getJSONData()).success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke.mock.calls[0][0].adminRoleWithheld).toBe(true);
    // Carried onto the queued job so its settled ledger row is attributed to the key.
    expect(mockInvoke.mock.calls[0][0].apiKeyId).toBe('k1');
  });

  it('strips server-owned fields from the returned session', async () => {
    mockGetOrCreateSession.mockResolvedValue({
      sessionId: 'sess-1',
      asyncPromises: [],
      session: {
        id: 'sess-1',
        systemPromptText: 'secret prompt',
        preauthorizedLakeIds: ['lake-1'],
        origin: { channel: 'api', apiKeyId: 'k1' },
      },
    });
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    const { session } = res._getJSONData();
    expect(session).toMatchObject({ id: 'sess-1', origin: { channel: 'api' } });
    expect(session).not.toHaveProperty('systemPromptText');
    expect(session).not.toHaveProperty('preauthorizedLakeIds');
    expect(session.origin).not.toHaveProperty('apiKeyId');
  });

  describe('viewer redaction of the returned quest', () => {
    const questWithOwnerOnlyFields = {
      id: 'quest-1',
      sessionId: 'sess-1',
      type: 'message',
      pendingAction: { tool: 'send_email', params: { to: 'x' }, ts: 1 },
      promptMeta: { functionCalls: [{ name: 'search', parameters: {}, returnValue: 'tool output' }] },
    };

    it.each([
      { who: 'a non-owner', sessionUserId: 'someone-else', isOwner: false },
      { who: 'the owner', sessionUserId: 'user-1', isOwner: true },
    ])('redacts the returned quest for the viewer role ($who)', async ({ sessionUserId, isOwner }) => {
      mockGetOrCreateSession.mockResolvedValue({
        sessionId: 'sess-1',
        asyncPromises: [],
        session: { id: 'sess-1', userId: sessionUserId },
      });
      mockInvoke.mockResolvedValue(questWithOwnerOnlyFields);
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(redactChatMessageForViewer).toHaveBeenCalledWith(questWithOwnerOnlyFields, isOwner);
    });
  });

  it('sends a response the contract declares in full, session document included', async () => {
    mockGetOrCreateSession.mockResolvedValue({
      sessionId: 'sess-1',
      asyncPromises: [],
      session: { id: 'sess-1', origin: { channel: 'api', apiKeyId: 'k1' } },
    });
    const warn = vi.spyOn(Logger.resetMetadata(), 'warn');
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(warn.mock.calls.filter(([message]) => String(message).startsWith('[contract]'))).toEqual([]);
  });

  describe('model admission refusal', () => {
    const ROUTE_LOG = '[DEBUG API] Error in generate-image endpoint:';

    it('answers a paid-plan refusal 403 with its message and logs it at warn, not error', async () => {
      const message =
        'Model "flux-pro-1.1-ultra" requires a paid plan. Upgrade your plan to use it, or choose one of the free-tier models.';
      mockInvoke.mockRejectedValue(new ForbiddenError(message, { errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE }));
      // req.logger is a per-request child, so spy on the class rather than the singleton.
      const warn = vi.spyOn(Logger.prototype, 'warn');
      const error = vi.spyOn(Logger.prototype, 'error');
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { prompt: 'a red bicycle', model: 'flux-pro-1.1-ultra' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData().error).toBe(message);
      expect(error).not.toHaveBeenCalled();
      expect(warn.mock.calls.some(([line]) => String(line).includes('model requires a paid plan'))).toBe(true);
    });

    it('keeps any other admission refusal at error', async () => {
      mockInvoke.mockRejectedValue(new ForbiddenError('Model "x" has no price configured and cannot be used'));
      const error = vi.spyOn(Logger.prototype, 'error');
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(error.mock.calls.some(([line]) => line === ROUTE_LOG)).toBe(true);
    });

    afterEach(() => vi.restoreAllMocks());
  });

  describe('referenceImageFabFileIds', () => {
    const REFS = ['ref-1', 'ref-2'];

    it('accepts reference images for a gpt-image model (200)', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({
        body: { prompt: 'a red bicycle', model: 'gpt-image-1', referenceImageFabFileIds: REFS },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ referenceImageFabFileIds: REFS }) })
      );
    });

    it('accepts reference images for FLUX.2 (200)', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({
        body: { prompt: 'a red bicycle', model: 'flux-2-pro', referenceImageFabFileIds: REFS },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ referenceImageFabFileIds: REFS }) })
      );
    });

    it('rejects too many FLUX.2 Klein references before enqueuing (400)', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({
        body: {
          prompt: 'a red bicycle',
          model: 'flux-2-klein-4b',
          referenceImageFabFileIds: ['a', 'b', 'c', 'd', 'e'],
        },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    const refIds = (count: number) => Array.from({ length: count }, (_, index) => `ref-${index}`);

    it('forwards 10 FLUX 3 references in the caller order (200)', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const refs = refIds(10).reverse();
      const { req, res } = fire({
        body: { prompt: 'a red bicycle', model: 'flux-3-image', referenceImageFabFileIds: refs },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ referenceImageFabFileIds: refs }) })
      );
    });

    it('accepts a primary plus 9 FLUX 3 references, the cap boundary (200)', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({
        body: {
          prompt: 'a red bicycle',
          model: 'flux-3-image',
          fabFileIds: ['primary'],
          referenceImageFabFileIds: refIds(9),
        },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke).toHaveBeenCalled();
    });

    it.each([
      ['an 11th FLUX 3 reference', { referenceImageFabFileIds: refIds(11) }, /at most 10 images/],
      [
        'a primary plus 10 FLUX 3 references',
        { fabFileIds: ['primary'], referenceImageFabFileIds: refIds(10) },
        /fabFileIds plus referenceImageFabFileIds accept at most 10 images/,
      ],
    ])('rejects %s before enqueuing (400)', async (_label, extra, message) => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { prompt: 'a red bicycle', model: 'flux-3-image', ...extra } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().error).toMatch(message);
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rejects reference images for a non-gpt-image model (400) before creating a session or enqueuing', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({
        body: { prompt: 'a red bicycle', model: 'flux-pro-1.1', referenceImageFabFileIds: REFS },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().error).toMatch(/referenceImageFabFileIds.*flux-pro-1\.1/);
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('accepts a non-gpt-image model with no reference images (200)', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({
        body: { prompt: 'a red bicycle', model: 'flux-pro-1.1', referenceImageFabFileIds: [] },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke).toHaveBeenCalledTimes(1);
    });
  });

  it('rejects a body that fails the contract schema (422) before enqueuing generation', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire({ body: { prompt: 'a red bicycle' } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(422);
    expect(res._getJSONData().error).toMatch(/model/);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('ignores a caller-sent intent/promptEnhancement: both come from the prompt resolver', async () => {
    const { req, res } = fire({
      apiKey: null,
      body: {
        prompt: 'a red bicycle on a white background',
        model: 'gpt-image-1',
        intent: 'continuation',
        promptEnhancement: { originalPrompt: 'x', enhancedPrompt: 'y', promptWasEnhanced: true },
      },
    });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockInvoke).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          intent: 'fresh',
          promptEnhancement: expect.objectContaining({ originalPrompt: 'a red bicycle on a white background' }),
        }),
      })
    );
  });

  describe('prompt_resolution', () => {
    const LITERAL_PROMPT = 'a different variant';
    const REWRITTEN_PROMPT = 'a red bicycle on a white background, different variant';

    beforeEach(() => {
      mockGetRecentHistory.mockResolvedValue([{ id: 'prior-quest', images: ['prior.png'] }]);
      mockResolveImagePrompt.mockResolvedValue({ rewrittenPrompt: REWRITTEN_PROMPT, intent: 'continuation' });
    });

    it.each([undefined, 'auto'] as const)('rewrites a continuation when prompt_resolution is %s', async mode => {
      const { req, res } = fire({
        apiKey: null,
        body: { prompt: LITERAL_PROMPT, model: 'gpt-image-1', ...(mode ? { prompt_resolution: mode } : {}) },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toMatchObject({ promptWasEnhanced: true, intent: 'continuation' });
      expect(mockInvoke).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ prompt: REWRITTEN_PROMPT }) })
      );
    });

    it('sends a literal prompt unchanged and skips the history resolver', async () => {
      const { req, res } = fire({
        apiKey: null,
        body: { prompt: LITERAL_PROMPT, model: 'gpt-image-1', prompt_resolution: 'literal' },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toMatchObject({
        enhancedPrompt: LITERAL_PROMPT,
        promptWasEnhanced: false,
        intent: 'fresh',
      });
      expect(mockGetRecentHistory).not.toHaveBeenCalled();
      expect(mockResolveImagePrompt).not.toHaveBeenCalled();
      const invokedBody = mockInvoke.mock.calls[0][0].body;
      expect(invokedBody).toMatchObject({
        prompt: LITERAL_PROMPT,
        intent: 'fresh',
        promptEnhancement: { originalPrompt: LITERAL_PROMPT, enhancedPrompt: LITERAL_PROMPT, promptWasEnhanced: false },
      });
      expect(invokedBody).not.toHaveProperty('prompt_resolution');
    });

    it('rejects an unknown prompt_resolution (422) before enqueuing generation', async () => {
      const { req, res } = fire({
        apiKey: null,
        body: { prompt: LITERAL_PROMPT, model: 'gpt-image-1', prompt_resolution: 'verbatim' },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });

  it('answers a used-up daily image limit with its 429 before creating a session or any model call', async () => {
    mockDailyLimit.mockRejectedValueOnce(
      new TooManyRequestsError('limit reached', { errorCode: 'daily_free_limit_reached', retryAfter: 90 })
    );
    const { req, res } = fire({ apiKey: null });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getJSONData()).toMatchObject({ errorCode: 'daily_free_limit_reached', error: 'limit reached' });
    expect(res.getHeader('Retry-After')).toBe('90');
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockResolveImagePrompt).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('checks the daily image limit against the account the generation bills', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE], {
      billingOwnerType: CreditHolderType.Organization,
      organizationId: HOME_ORG,
    });
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockDailyLimit).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'image', billingOrganizationId: HOME_ORG })
    );
  });

  it('serves the legacy /api/ai/generate-image path with the same handler', () => {
    expect(legacyHandler).toBe(handler);
  });

  // The sunset date is a promise to API clients; the /api/ai/generate-image alias shares this handler (asserted above).
  it('sends Deprecation, Sunset (2027-02-17) and a Link to /api/v1/image-jobs', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Deprecation')).toBe('@1794873600');
    expect(res.getHeader('Sunset')).toBe('Wed, 17 Feb 2027 00:00:00 GMT');
    expect(res.getHeader('Link')).toBe('</api/v1/image-jobs>; rel="successor-version"');
  });

  it('leaves JWT/browser callers unaffected (200, no api key)', async () => {
    const { req, res } = fire({ apiKey: null });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockValidate).not.toHaveBeenCalled();
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  describe('callbackUrl', () => {
    const VALID_BODY = { prompt: 'a red bicycle on a white background', model: 'gpt-image-1' };

    it('rejects a callbackUrl from a JWT caller (400) before enqueuing - no per-key signing secret to arm', async () => {
      const { req, res } = fire({ apiKey: null, body: { ...VALID_BODY, callbackUrl: 'https://example.com/hook' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().error).toMatch(/api key/i);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rejects a non-https callbackUrl (422) before enqueuing', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { ...VALID_BODY, callbackUrl: 'http://example.com/hook' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().error).toMatch(/callbackUrl|https/i);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rejects an API-key callbackUrl with 400 on a deployment with no callback queue', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      mockGetGenerationCallbackQueueUrl.mockReturnValueOnce(undefined);
      const { req, res } = fire({ body: { ...VALID_BODY, callbackUrl: 'https://example.com/hook' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().error).toMatch(/not supported on this deployment/);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rejects an API-key caller whose key has no callback signing secret (400) before enqueuing', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      mockFindCallbackSigningSecret.mockResolvedValue(null);
      const { req, res } = fire({ body: { ...VALID_BODY, callbackUrl: 'https://example.com/hook' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().error).toMatch(/\/api\/user-api-keys\/k1\/callback-secret/);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('arms a pending callback on the quest for an API-key caller with a signing secret (200)', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      mockFindCallbackSigningSecret.mockResolvedValue({
        secret: 'whsec_test',
        userId: 'user-1',
        status: ApiKeyStatus.ACTIVE,
      });
      mockArmCallback.mockImplementation(async (_questId: string, target: { url: string; apiKeyId: string }) => {
        mockFindCallbackById.mockResolvedValue({ ...target, state: 'pending' });
      });
      const { req, res } = fire({ body: { ...VALID_BODY, callbackUrl: 'https://example.com/hook' } });

      await handler(req, res);

      expect(res._getStatusCode()).toBe(200);
      expect(mockArmCallback).toHaveBeenCalledWith('quest-1', { url: 'https://example.com/hook', apiKeyId: 'k1' });
      await expect(questRepository.findCallbackById('quest-1')).resolves.toEqual({
        url: 'https://example.com/hook',
        apiKeyId: 'k1',
        state: 'pending',
      });
    });
  });

  describe('billing target (API key)', () => {
    const KEY_ORG = 'd'.repeat(24);
    const OTHER_ORG = 'b'.repeat(24);
    const HOME_ORG = 'c'.repeat(24);
    const base = { prompt: 'a red bicycle', model: 'gpt-image-1' };
    const orgKey = () =>
      validateWithScopes([ApiKeyScope.AI_GENERATE], {
        billingOwnerType: CreditHolderType.Organization,
        organizationId: KEY_ORG,
      });
    const billedOrg = () => mockInvoke.mock.calls[0][0].body.organizationId;

    it('bills the key org when the body names none', async () => {
      orgKey();
      const { req, res } = fire({ body: base });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBe(KEY_ORG);
    });

    it('bills the key org when the body names the same org', async () => {
      orgKey();
      const { req, res } = fire({ body: { ...base, organizationId: KEY_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBe(KEY_ORG);
    });

    it.each([
      ['another org', OTHER_ORG],
      ['null (personal)', null],
    ])('refuses %s on an org-billed key (403) before enqueuing', async (_label, orgId) => {
      orgKey();
      const { req, res } = fire({ body: { ...base, organizationId: orgId } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData()).toMatchObject({ errorCode: 'billing_organization_mismatch' });
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });

    it('refuses an org-billed key whose org no longer exists (400) before enqueuing', async () => {
      orgKey();
      mockOrgFindById.mockResolvedValue(null);
      const { req, res } = fire({ body: base });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });

    it('keeps a personal key on the home org when the body names none', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      mockUserFindById.mockResolvedValue({ ...USER, organizationId: HOME_ORG });
      const { req, res } = fire({ body: base });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBe(HOME_ORG);
      expect(mockOrgFindById).not.toHaveBeenCalled();
    });

    it('keeps a personal key on the org the body names', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { ...base, organizationId: HOME_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBe(HOME_ORG);
    });

    it('keeps a session caller on the org the body names', async () => {
      const { req, res } = fire({ apiKey: null, body: { ...base, organizationId: HOME_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBe(HOME_ORG);
      expect(mockOrgFindById).not.toHaveBeenCalled();
    });

    it.each(['', '   '])('rejects a blank organizationId %j (422) instead of billing personal', async orgId => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { ...base, organizationId: orgId } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });

  describe('organization_id (the snake_case alias)', () => {
    const base = { prompt: 'a red bicycle', model: 'gpt-image-1' };
    const billedOrg = () => mockInvoke.mock.calls[0][0].body.organizationId;
    const withHomeOrg = (req: { user?: Record<string, unknown> }) => {
      req.user = { ...JWT_USER, organizationId: HOME_ORG };
    };

    it('resolves organization_id like organizationId', async () => {
      const { req, res } = fire({ apiKey: null, body: { ...base, organization_id: HOME_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBe(HOME_ORG);
    });

    it('bills the personal account for organization_id: null, without a home-org fallback', async () => {
      const { req, res } = fire({ apiKey: null, body: { ...base, organization_id: null } });
      withHomeOrg(req);
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBeNull();
      expect(mockOrgFindAccessibleById).not.toHaveBeenCalled();
    });

    it('falls back to the home org when the body names none', async () => {
      const { req, res } = fire({ apiKey: null, body: base });
      withHomeOrg(req);
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBe(HOME_ORG);
    });

    it('rejects an organization_id the caller cannot access (403) before enqueuing', async () => {
      const FOREIGN_ORG = 'b'.repeat(24);
      const { req, res } = fire({ apiKey: null, body: { ...base, organization_id: FOREIGN_ORG } });
      withHomeOrg(req);
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(mockOrgFindAccessibleById).toHaveBeenCalledWith(expect.anything(), FOREIGN_ORG);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('accepts both keys when they agree', async () => {
      const { req, res } = fire({ apiKey: null, body: { ...base, organizationId: null, organization_id: null } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBeNull();
    });

    it.each([
      ['organizationId names one org and organization_id another', { organizationId: HOME_ORG, organization_id: null }],
      ['the conflict points the other way', { organizationId: null, organization_id: HOME_ORG }],
    ])('rejects a disagreement (422) before any session or quest: %s', async (_label, orgs) => {
      const { req, res } = fire({ apiKey: null, body: { ...base, ...orgs } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().error).toMatch(/organizationId and organization_id disagree/);
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it.each(['', '   '])('rejects a blank organization_id %j (422) instead of billing personally', async blank => {
      const { req, res } = fire({ apiKey: null, body: { ...base, organization_id: blank } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it.each([
      'organizationID',
      'billing_org_id',
      'orgId',
      'billingOrganizationId',
      'billingAccountId',
      'billed_organization_id',
      'payerOrgId',
      'payer_org_id',
    ])('rejects the unknown billing-shaped key %s (422) before any session, resolver or quest', async key => {
      const { req, res } = fire({ apiKey: null, body: { ...base, [key]: 'orgA' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().error).toContain(key);
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('route -> invoke -> queued SQS body: organization_id null stays null, omitted becomes the home org', async () => {
      const queued: Array<Record<string, unknown>> = [];
      const service = new ImageGenerationService({
        assertModelAdmission: async () => {},
        db: {
          sessions: { findById: vi.fn(async () => ({ id: 'sess-1' })) },
          quests: {
            getMostRecentChatHistory: vi.fn(async () => []),
            create: vi.fn(async (q: Record<string, unknown>) => ({ id: 'quest-1', ...q })),
          },
        },
        startImageGenerationProcess: async queueBody => {
          queued.push(JSON.parse(JSON.stringify(queueBody)));
        },
      } as unknown as ConstructorParameters<typeof ImageGenerationService>[0]);
      mockInvoke.mockImplementation((args: Parameters<typeof service.invoke>[0]) => service.invoke(args));

      const a = fire({ apiKey: null, body: { ...base, organization_id: null } });
      withHomeOrg(a.req);
      await handler(a.req, a.res);
      expect(a.res._getStatusCode()).toBe(200);
      // process() bills `organizationId ? org : personal`, so null here is the personal ledger.
      expect(queued[0]).toHaveProperty('organizationId', null);

      const b = fire({ apiKey: null, body: base });
      withHomeOrg(b.req);
      await handler(b.req, b.res);
      expect(queued[1]).toHaveProperty('organizationId', HOME_ORG);
    });
  });

  describe('run (completion run budget)', () => {
    const RUN_ID = '0b6f3c2e-7d4a-4f51-9a8e-2c1d5e6f7a80';
    const base = { prompt: 'a red bicycle', model: 'gpt-image-1', run: { runId: RUN_ID, role: 'worker' } };
    const storedRun = (fields: Record<string, unknown> = {}) => ({
      runId: RUN_ID,
      userId: JWT_USER.id,
      ownerType: CreditHolderType.User,
      ownerId: JWT_USER.id,
      ...fields,
    });
    const invoked = () => mockInvoke.mock.calls[0][0];
    // Stands in for ImageGeneration.invoke's headroom check with a fixed render price.
    const invokeCheckingHeadroom = (credits: number) =>
      mockInvoke.mockImplementation(async (args: { run?: { assertHeadroom(c: number): Promise<void> } }) => {
        await args.run?.assertHeadroom(credits);
        return { id: 'quest-1', sessionId: 'sess-1', type: 'message' };
      });

    it("passes the run to the generation as a tool call and bills the run's account over the home org", async () => {
      mockRunFindById.mockResolvedValue(storedRun());
      const { req, res } = fire({ apiKey: null, body: base });
      req.user = { ...JWT_USER, organizationId: HOME_ORG };
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invoked().run.attribution).toEqual({ runId: RUN_ID, role: 'worker', purpose: 'tool' });
      expect(invoked().body.organizationId).toBeNull();
      expect(invoked().body).not.toHaveProperty('run');
    });

    it("refuses another caller's run (404 run_not_found) before creating a session or enqueuing", async () => {
      mockRunFindById.mockResolvedValue(storedRun({ userId: 'someone-else', ownerId: 'someone-else' }));
      const { req, res } = fire({ apiKey: null, body: base });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(404);
      expect(res._getJSONData()).toMatchObject({ errorCode: 'run_not_found' });
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });

    it('refuses a billing organization other than the account the run bills (403)', async () => {
      mockRunFindById.mockResolvedValue(storedRun());
      const { req, res } = fire({ apiKey: null, body: { ...base, organizationId: HOME_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData()).toMatchObject({ errorCode: 'billing_organization_mismatch' });
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('answers 422 run_budget_exhausted when the run has too little left for the render', async () => {
      mockRunFindById.mockResolvedValue(storedRun({ budgetCredits: 100, committedCredits: 70 }));
      invokeCheckingHeadroom(40);
      const { req, res } = fire({ apiKey: null, body: base });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData()).toMatchObject({ errorCode: 'run_budget_exhausted' });
    });

    it('queues the render when the run has room, without claiming any of it', async () => {
      mockRunFindById.mockResolvedValue(storedRun({ budgetCredits: 100, committedCredits: 60 }));
      invokeCheckingHeadroom(40);
      const { req, res } = fire({ apiKey: null, body: base });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockRunFindById).toHaveBeenCalledTimes(2);
    });

    it('passes no run and reads none without one', async () => {
      const { req, res } = fire({ apiKey: null, body: { prompt: 'a red bicycle', model: 'gpt-image-1' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invoked().run).toBeUndefined();
      expect(mockRunFindById).not.toHaveBeenCalled();
    });
  });
});
