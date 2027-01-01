// @vitest-environment node
/**
 * Integration test for POST /api/v1/image-edits (and its legacy alias /api/ai/edit-image).
 *
 * Mirrors image-generations.integration.test.ts: drives the real next-connect chain
 * `nextRouteForContract` assembles to prove `editImageContract` reaches `apiKeyAuth` and
 * body validation - a key lacking `ai:generate` is rejected 403 and a malformed body 422,
 * both before any billable edit is enqueued; a key holding the scope, and JWT callers,
 * pass through.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const {
  mockValidate,
  mockUserFindById,
  mockRateLimit,
  mockInvoke,
  mockGetOrCreateSession,
  mockResolveBillingOrgId,
  mockAssertUrlAllowed,
  mockFindCallbackSigningSecret,
  mockArmCallback,
  mockFindCallbackById,
  mockClaimCallbackDispatch,
  mockOrgFindById,
  mockOrgFindAccessibleById,
} = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockUserFindById: vi.fn(),
  mockRateLimit: vi.fn(),
  mockInvoke: vi.fn(),
  mockGetOrCreateSession: vi.fn(),
  mockResolveBillingOrgId: vi.fn(),
  mockAssertUrlAllowed: vi.fn(),
  mockFindCallbackSigningSecret: vi.fn(),
  mockArmCallback: vi.fn(),
  mockFindCallbackById: vi.fn(),
  mockClaimCallbackDispatch: vi.fn(),
  mockOrgFindById: vi.fn(),
  mockOrgFindAccessibleById: vi.fn(),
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
  // Keep the real (pure) extractApiKeyFromHeaders - apiKeyAuth imports it; only
  // checkApiKeyRateLimit is stubbed.
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockRateLimit(...a),
}));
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
      armCallback: (...a: unknown[]) => mockArmCallback(...a),
      findCallbackById: (...a: unknown[]) => mockFindCallbackById(...a),
      // Short-circuits dispatchQuestCallback (called from armGenerationCallback) so it never
      // reaches SQS/sst - dispatch mechanics are covered by dispatchQuestCallback.test.ts.
      claimCallbackDispatch: (...a: unknown[]) => mockClaimCallbackDispatch(...a),
    },
    userApiKeyRepository: {
      ...(actual.userApiKeyRepository as object),
      findCallbackSigningSecret: (...a: unknown[]) => mockFindCallbackSigningSecret(...a),
    },
    organizationRepository: {
      ...(actual.organizationRepository as object),
      findById: (...a: unknown[]) => mockOrgFindById(...a),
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
      armCallback: (...a: unknown[]) => mockArmCallback(...a),
      findCallbackById: (...a: unknown[]) => mockFindCallbackById(...a),
      // Short-circuits dispatchQuestCallback (called from armGenerationCallback) so it never
      // reaches SQS/sst - dispatch mechanics are covered by dispatchQuestCallback.test.ts.
      claimCallbackDispatch: (...a: unknown[]) => mockClaimCallbackDispatch(...a),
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
vi.mock('@bike4mind/server-utils/utils/orgAccess', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  resolveBillingOrgId: (...a: unknown[]) => mockResolveBillingOrgId(...a),
}));

const paidCallRun = vi.hoisted(() => ({
  resolve: vi.fn(async (_req: unknown, run: { runId: string } | undefined, _organizationId?: string | null) =>
    run ? { attribution: { ...run, purpose: 'tool' as const }, billingOrganizationId: null } : undefined
  ),
  assertHeadroom: vi.fn(async (_runId: string, _credits: number) => undefined),
}));
vi.mock('@server/completionRuns/paidCallRun', () => ({ resolvePaidCallRun: paidCallRun.resolve }));
vi.mock('@bike4mind/server-utils/billing/runBudgetClaim', () => ({
  assertRunBudgetHeadroom: paidCallRun.assertHeadroom,
}));

vi.mock('@bike4mind/server-utils/imageGenerations/imageEdit', () => ({
  getImageEdit: () => ({ invoke: (...a: unknown[]) => mockInvoke(...a) }),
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

import handler from '../image-edits';
import legacyHandler from '../../ai/edit-image';
import { questRepository } from '@bike4mind/database';
import {
  ApiKeyScope,
  ApiKeyStatus,
  CreditHolderType,
  ForbiddenError,
  ImageQuestSchema,
  NotFoundError,
  TooManyRequestsError,
  UnprocessableEntityError,
} from '@bike4mind/common';

const VALID_KEY = 'sk-test-valid-key';
const USER = { id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false };
const HOME_ORG = 'c'.repeat(24);

function fire({
  apiKey = VALID_KEY as string | null,
  body = {},
}: { apiKey?: string | null; body?: Record<string, unknown> } = {}) {
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: '/api/v1/image-edits',
      body: {
        prompt: 'make the sky bluer',
        model: 'gpt-image-1',
        sessionId: 's1',
        image: 'https://example.com/source.png',
        fabFileIds: ['mask-1'],
        ...body,
      },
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

describe('POST /api/v1/image-edits (integration - contract auth + validation)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFindById.mockResolvedValue(USER);
    mockOrgFindById.mockImplementation(async (id: string) => ({ id, userId: 'owner', users: [{ userId: 'user-1' }] }));
    mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockInvoke.mockResolvedValue({ id: 'quest-1', sessionId: 's1', type: 'message' });
    mockGetOrCreateSession.mockResolvedValue({ session: { id: 's1' }, sessionId: 's1', asyncPromises: [] });
    mockResolveBillingOrgId.mockImplementation(async (_req: unknown, id: string | null | undefined) => id ?? null);
    mockAssertUrlAllowed.mockResolvedValue(undefined);
    mockFindCallbackSigningSecret.mockResolvedValue(null);
    mockClaimCallbackDispatch.mockResolvedValue(null);
    mockArmCallback.mockResolvedValue(undefined);
    mockFindCallbackById.mockResolvedValue(null);
  });

  it('never returns the stored attachment sender of a retried turn', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    mockInvoke.mockResolvedValue({ id: 'quest-1', sessionId: 's1', type: 'message', attachmentsSentBy: 'user-2' });
    // Only a production build sends what the contract does not declare; elsewhere the route layer strips it.
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();
    const { default: productionHandler } = await import('../image-edits');
    vi.unstubAllEnvs();
    const { req, res } = fire();
    await productionHandler(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: 'quest-1' });
    expect(res._getJSONData()).not.toHaveProperty('attachmentsSentBy');
  });

  it('refuses a caller over the free-tier daily cap (429) before creating a session or enqueuing the edit', async () => {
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

  it('checks the daily cap against the organization the edit bills', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE], {
      billingOwnerType: CreditHolderType.Organization,
      organizationId: HOME_ORG,
    });
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockCheckDailyCap).toHaveBeenCalledWith(expect.objectContaining({ billingOrganizationId: HOME_ORG }));
  });

  it('rejects a key lacking ai:generate (403) before enqueuing the edit', async () => {
    validateWithScopes([ApiKeyScope.READ_FILES]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().error).toMatch(/insufficient/i);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('accepts a key with ai:generate (200) and enqueues the edit', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: 'quest-1' });
    expect(ImageQuestSchema.safeParse(res._getJSONData()).success).toBe(true);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke.mock.calls[0][0].adminRoleWithheld).toBe(true);
    // Carried onto the queued job so its settled ledger row is attributed to the key.
    expect(mockInvoke.mock.calls[0][0].apiKeyId).toBe('k1');
  });

  describe('referenceImageFabFileIds', () => {
    const REFS = ['ref-1', 'ref-2'];

    it('accepts reference images for a gpt-image model (200)', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { referenceImageFabFileIds: REFS } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ referenceImageFabFileIds: REFS }) })
      );
    });

    it('rejects reference images for a non-gpt-image model (400) before creating a session or enqueuing', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { model: 'flux-pro-1.1', referenceImageFabFileIds: REFS } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().error).toMatch(/referenceImageFabFileIds.*flux-pro-1\.1/);
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });

  describe('FLUX 3 region edits', () => {
    const region = { prompt: 'blue sky', bbox: [0.1, 0.2, 0.5, 0.8] };
    it('queues a valid no-mask region edit without stripping the regions', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { model: 'flux-3-image-klein', fabFileIds: [], edit_regions: [region] } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockInvoke).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({ model: 'flux-3-image-klein', fabFileIds: [], edit_regions: [region] }),
        })
      );
    });
    it.each([
      [{ ...region, bbox: [-0.1, 0, 1, 1] }],
      [{ ...region, bbox: [0.1001, 0.2, 0.1002, 0.9] }],
      Array.from({ length: 9 }, () => region),
    ])('rejects invalid regions before creating a session or queueing', async (...edit_regions) => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { model: 'flux-3-image-klein', fabFileIds: [], edit_regions } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });
    it('refuses a painted mask before creating a session or queueing', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({
        body: { model: 'flux-3-image-klein', fabFileIds: ['mask'], edit_regions: [region] },
      });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });

  it('rejects a body that fails the contract schema (422) before enqueuing the edit', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire({ body: { image: undefined } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(422);
    expect(res._getJSONData().error).toMatch(/image/);
    expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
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
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('checks the daily image limit against the account the edit bills', async () => {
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

  it('serves the legacy /api/ai/edit-image path with the same handler', () => {
    expect(legacyHandler).toBe(handler);
  });

  // The sunset date is a promise to API clients; the /api/ai/edit-image alias shares this handler (asserted above).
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
    it('rejects a callbackUrl from a JWT caller (400) before enqueuing - no per-key signing secret to arm', async () => {
      const { req, res } = fire({ apiKey: null, body: { callbackUrl: 'https://example.com/hook' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().error).toMatch(/api key/i);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rejects a non-https callbackUrl (422) before enqueuing', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { callbackUrl: 'http://example.com/hook' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().error).toMatch(/callbackUrl|https/i);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rejects an API-key callbackUrl with 400 on a deployment with no callback queue', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      mockGetGenerationCallbackQueueUrl.mockReturnValueOnce(undefined);
      const { req, res } = fire({ body: { callbackUrl: 'https://example.com/hook' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().error).toMatch(/not supported on this deployment/);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rejects an API-key caller whose key has no callback signing secret (400) before enqueuing', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      mockFindCallbackSigningSecret.mockResolvedValue(null);
      const { req, res } = fire({ body: { callbackUrl: 'https://example.com/hook' } });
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
      const { req, res } = fire({ body: { callbackUrl: 'https://example.com/hook' } });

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

  describe('caller scoping', () => {
    it('rejects an organizationId the caller is not a member of (403) before enqueuing', async () => {
      // The real resolveBillingOrgId -> resolveActiveOrg chain runs here with only the membership
      // gate stubbed, so this pins the status the route actually returns, not a mocked rejection.
      // Unlike llm.integration.test.ts, orgAccess stays mocked file-wide because the forwarding
      // case below needs mockResolveBillingOrgId to return a fixed org.
      const { resolveBillingOrgId: realResolveBillingOrgId } = await vi.importActual<
        typeof import('@bike4mind/server-utils/utils/orgAccess')
      >('@bike4mind/server-utils/utils/orgAccess');
      mockResolveBillingOrgId.mockImplementation(realResolveBillingOrgId);
      mockOrgFindAccessibleById.mockResolvedValueOnce(null);
      const { req, res } = fire({ apiKey: null, body: { organizationId: 'foreign-org' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(mockOrgFindAccessibleById).toHaveBeenCalledWith(expect.anything(), 'foreign-org');
      expect(mockResolveBillingOrgId).toHaveBeenCalledWith(expect.anything(), 'foreign-org');
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rejects a sessionId the caller cannot write to (404) before enqueuing', async () => {
      mockGetOrCreateSession.mockRejectedValue(new NotFoundError('Session not found'));
      const { req, res } = fire({ apiKey: null, body: { sessionId: 'foreign' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(404);
      expect(mockGetOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'foreign' }));
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('passes an omitted organizationId to the resolver as undefined and forwards its result', async () => {
      mockResolveBillingOrgId.mockResolvedValueOnce('own-org');
      const { req, res } = fire({ apiKey: null, body: { sessionId: 's1' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockResolveBillingOrgId).toHaveBeenCalledWith(expect.anything(), undefined);
      expect(mockInvoke).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ organizationId: 'own-org' }) })
      );
    });
  });

  describe('billing target (API key)', () => {
    const KEY_ORG = 'd'.repeat(24);
    const OTHER_ORG = 'b'.repeat(24);
    const base = {};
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
    });

    it('refuses an org-billed key whose org no longer exists (400) before enqueuing', async () => {
      orgKey();
      mockOrgFindById.mockResolvedValue(null);
      const { req, res } = fire({ body: base });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(400);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('keeps a personal key on the home org when the body names none', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      mockResolveBillingOrgId.mockResolvedValueOnce(HOME_ORG);
      const { req, res } = fire({ body: base });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockResolveBillingOrgId).toHaveBeenCalledWith(expect.anything(), undefined);
      expect(billedOrg()).toBe(HOME_ORG);
      expect(mockOrgFindById).not.toHaveBeenCalled();
    });

    it('keeps a personal key on the org the body names', async () => {
      validateWithScopes([ApiKeyScope.AI_GENERATE]);
      const { req, res } = fire({ body: { ...base, organizationId: HOME_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockResolveBillingOrgId).toHaveBeenCalledWith(expect.anything(), HOME_ORG);
      expect(billedOrg()).toBe(HOME_ORG);
    });

    it('keeps a session caller on the org the body names', async () => {
      const { req, res } = fire({ apiKey: null, body: { ...base, organizationId: HOME_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockResolveBillingOrgId).toHaveBeenCalledWith(expect.anything(), HOME_ORG);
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
    const billedOrg = () => mockInvoke.mock.calls[0][0].body.organizationId;

    it('maps organization_id onto the billing org and strips the alias from the queued body', async () => {
      const { req, res } = fire({ apiKey: null, body: { organization_id: HOME_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockResolveBillingOrgId).toHaveBeenCalledWith(expect.anything(), HOME_ORG);
      expect(billedOrg()).toBe(HOME_ORG);
      expect(mockInvoke.mock.calls[0][0].body).not.toHaveProperty('organization_id');
    });

    it('bills the personal account for organization_id: null', async () => {
      const { req, res } = fire({ apiKey: null, body: { organization_id: null } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockResolveBillingOrgId).toHaveBeenCalledWith(expect.anything(), null);
      expect(billedOrg()).toBeNull();
    });

    it('accepts both keys when they agree', async () => {
      const { req, res } = fire({ apiKey: null, body: { organizationId: HOME_ORG, organization_id: HOME_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(billedOrg()).toBe(HOME_ORG);
    });

    it.each([
      ['organizationId names one org and organization_id another', { organizationId: HOME_ORG, organization_id: null }],
      ['the conflict points the other way', { organizationId: null, organization_id: HOME_ORG }],
    ])('rejects a disagreement (422) before resolving billing or enqueuing: %s', async (_label, orgs) => {
      const { req, res } = fire({ apiKey: null, body: orgs });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().error).toMatch(/organizationId and organization_id disagree/);
      expect(mockResolveBillingOrgId).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it.each(['', '   '])('rejects a blank organization_id %j (422) instead of billing personally', async blank => {
      const { req, res } = fire({ apiKey: null, body: { organization_id: blank } });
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
    ])('rejects the unknown billing-shaped key %s (422) before resolving billing or enqueuing', async key => {
      const { req, res } = fire({ apiKey: null, body: { [key]: 'orgA' } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData().error).toContain(key);
      expect(mockResolveBillingOrgId).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('honours organization_id on an org-billed key that names its own org', async () => {
      const KEY_ORG = 'd'.repeat(24);
      validateWithScopes([ApiKeyScope.AI_GENERATE], {
        billingOwnerType: CreditHolderType.Organization,
        organizationId: KEY_ORG,
      });
      const { req, res } = fire({ body: { organization_id: KEY_ORG } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      // An org-billed key follows the key: the mapper hands its org to resolveMediaBillingOrgId,
      // which needs no membership lookup because the body agrees with the key.
      expect(billedOrg()).toBe(KEY_ORG);
    });
  });

  describe('run (completion run budget)', () => {
    const RUN_ID = '0b6f3c2e-7d4a-4f51-9a8e-2c1d5e6f7a80';
    const runBody = { runId: RUN_ID, role: 'worker' as const };
    const attribution = { ...runBody, purpose: 'tool' as const };
    const invoked = () => mockInvoke.mock.calls[0][0];

    it("passes the run to the edit as a tool call and bills the run's account", async () => {
      paidCallRun.resolve.mockResolvedValueOnce({ attribution, billingOrganizationId: 'run-org' });
      const { req, res } = fire({ apiKey: null, body: { run: runBody } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(paidCallRun.resolve).toHaveBeenCalledWith(expect.anything(), runBody, undefined);
      expect(mockResolveBillingOrgId).not.toHaveBeenCalled();
      expect(invoked().run.attribution).toEqual(attribution);
      expect(invoked().body.organizationId).toBe('run-org');
      expect(invoked().body).not.toHaveProperty('run');
    });

    it("checks the run's headroom through assertRunBudgetHeadroom", async () => {
      mockInvoke.mockImplementationOnce(async (args: { run?: { assertHeadroom(c: number): Promise<void> } }) => {
        await args.run?.assertHeadroom(40);
        return { id: 'quest-1', sessionId: 's1', type: 'message' };
      });
      const { req, res } = fire({ apiKey: null, body: { run: runBody } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(paidCallRun.assertHeadroom).toHaveBeenCalledWith(RUN_ID, 40);
    });

    it("refuses another caller's run (404 run_not_found) before creating a session or enqueuing", async () => {
      paidCallRun.resolve.mockRejectedValueOnce(new NotFoundError('Run not found', { errorCode: 'run_not_found' }));
      const { req, res } = fire({ apiKey: null, body: { run: runBody } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(404);
      expect(res._getJSONData()).toMatchObject({ errorCode: 'run_not_found' });
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(mockGetOrCreateSession).not.toHaveBeenCalled();
    });

    it('passes the billing organization to the run check, which refuses a different account (403)', async () => {
      paidCallRun.resolve.mockRejectedValueOnce(
        new ForbiddenError('This run bills a different account', { errorCode: 'billing_organization_mismatch' })
      );
      const { req, res } = fire({ apiKey: null, body: { run: runBody, organization_id: null } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(403);
      expect(paidCallRun.resolve).toHaveBeenCalledWith(expect.anything(), runBody, null);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('answers 422 run_budget_exhausted when the run has too little left for the edit', async () => {
      mockInvoke.mockRejectedValueOnce(
        new UnprocessableEntityError('run budget used up', { errorCode: 'run_budget_exhausted' })
      );
      const { req, res } = fire({ apiKey: null, body: { run: runBody } });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(422);
      expect(res._getJSONData()).toMatchObject({ errorCode: 'run_budget_exhausted' });
    });

    it('passes no run without one', async () => {
      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(invoked().run).toBeUndefined();
    });
  });
});
