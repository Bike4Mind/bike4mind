import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response, NextFunction } from 'express';
import {
  ApiKeyScope,
  orgApiKeyReachOf,
  CreditHolderType,
  ForbiddenError,
  InternalServerError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '@bike4mind/common';
import { LEGACY_SCOPE_PASS_LOG, SCOPE_STAGING_ENV_VAR } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { ApiKeyUsageManager } from '@bike4mind/server-utils/managers/apiKeyUsageManager';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';

const {
  validateUserApiKeyMock,
  findOwnerOfDisabledUserApiKeyMock,
  isExpiredExplicitScopeOnlyKeyMock,
  findByIdMock,
  resolveUntrustedKeyLimitsMock,
  isApiKeyAccessAllowedMock,
  unpaidMcpTierMock,
  resolveOrgApiKeyReachMock,
  recordSideAppRefusalMock,
} = vi.hoisted(() => ({
  unpaidMcpTierMock: vi.fn((): 'nonSpending' | 'none' => 'none'),
  recordSideAppRefusalMock: vi.fn(),
  validateUserApiKeyMock: vi.fn(),
  findOwnerOfDisabledUserApiKeyMock: vi.fn(),
  isExpiredExplicitScopeOnlyKeyMock: vi.fn(async () => false),
  findByIdMock: vi.fn(),
  resolveUntrustedKeyLimitsMock: vi.fn(async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  })),
  isApiKeyAccessAllowedMock: vi.fn(async (_user: unknown, _billing?: unknown, _req?: unknown) => true),
  resolveOrgApiKeyReachMock: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/auth/sideAppRefusal', () => ({ recordSideAppRefusal: recordSideAppRefusalMock }));
vi.mock('@server/organizations/orgApiKeyReach', () => ({ resolveOrgApiKeyReach: resolveOrgApiKeyReachMock }));

// The real accountBlockReasons (services/userService/accountState) drives the account-state gate.
vi.mock('@bike4mind/services/userApiKeyService/validate', () => ({
  validateUserApiKey: validateUserApiKeyMock,
  findOwnerOfDisabledUserApiKey: findOwnerOfDisabledUserApiKeyMock,
  isExpiredExplicitScopeOnlyKey: isExpiredExplicitScopeOnlyKeyMock,
}));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', () => ({
  userApiKeyRepository: {},
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  User: { findById: findByIdMock },
}));
vi.mock('@bike4mind/server-utils/auth/ability', () => ({ default: () => ({}) }));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: resolveUntrustedKeyLimitsMock,
}));
// The tier wraps the boolean switch as the real gate does: an owner it refuses may keep the non-spending tier on
// an MCP key (unpaidMcpTierMock stands in for the paid-mode read). The real rule is pinned in
// packages/server-utils/src/utils/apiKeyAccessGate.test.ts, so a drift there does not show up here.
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', () => ({
  API_KEY_ACCESS_DENIED_MESSAGE: 'API keys require an active paid subscription',
  resolveApiKeyAccessTier: async (
    user: unknown,
    key?: { explicitScopeOnly?: boolean; oauthExchangeClientId?: string },
    req?: unknown
  ) => {
    if (await isApiKeyAccessAllowedMock(user, key, req)) return 'full';
    return key?.explicitScopeOnly && !key.oauthExchangeClientId ? unpaidMcpTierMock() : 'none';
  },
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/server-utils/managers/apiKeyUsageManager', () => ({
  ApiKeyUsageManager: { logUsage: vi.fn().mockResolvedValue(undefined) },
}));

import { apiKeyAuth } from './apiKeyAuth';

const KEY = 'b4m_live_0123456789abcdef0123456789abcdef';

const makeReq = () =>
  ({
    headers: { 'x-api-key': KEY },
    method: 'GET',
    originalUrl: '/api/v1/sessions',
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  }) as unknown as Request & { logger: { warn: ReturnType<typeof vi.fn> } };

const makeRes = () => ({ once: vi.fn(), setHeader: vi.fn(), statusCode: 200 }) as unknown as Response;

/** Runs the middleware and reports whether it called next() or threw. */
const run = async (
  required: ApiKeyScope[] | undefined,
  req: Request,
  alsoRequired?: ApiKeyScope[],
  options?: Parameters<typeof apiKeyAuth>[2]
) => {
  const next = vi.fn() as unknown as NextFunction;
  try {
    await apiKeyAuth(required, alsoRequired, options)(req, makeRes(), next);
  } catch (err) {
    return { passed: false, error: err as Error };
  }
  return { passed: (next as unknown as ReturnType<typeof vi.fn>).mock.calls.length > 0, error: undefined };
};

describe('apiKeyAuth scope gate', () => {
  const originalStaging = process.env[SCOPE_STAGING_ENV_VAR];

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env[SCOPE_STAGING_ENV_VAR];
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
    findByIdMock.mockResolvedValue({ id: 'user-1', isBanned: false });
  });

  afterEach(() => {
    if (originalStaging === undefined) delete process.env[SCOPE_STAGING_ENV_VAR];
    else process.env[SCOPE_STAGING_ENV_VAR] = originalStaging;
  });

  it('403s a key that holds none of the required scopes', async () => {
    const { passed, error } = await run([ApiKeyScope.AI_GENERATE], makeReq());
    expect(passed).toBe(false);
    expect(error?.message).toMatch(/Insufficient API key permissions/);
    // errorHandler spreads additionalInfo into the body, so this is what the caller reads.
    // Exact match: the key's held scope (AI_CHAT) must not appear.
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as ForbiddenError).additionalInfo).toEqual({ required_scopes: [ApiKeyScope.AI_GENERATE] });
  });

  it('tells a key its own scopes, on the scope 403 as on an admitted call, and nothing for a key that fails', async () => {
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.FUNCTIONS_INVOKE],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
    const scopesHeader = async (required: ApiKeyScope[]) => {
      const res = makeRes();
      await apiKeyAuth(required)(makeReq(), res, vi.fn() as unknown as NextFunction).catch(() => undefined);
      return vi.mocked(res.setHeader).mock.calls.filter(([name]) => name === 'X-Api-Key-Scopes');
    };

    expect(await scopesHeader([ApiKeyScope.API_KEYS_MANAGE])).toEqual([['X-Api-Key-Scopes', 'functions:invoke']]);
    expect(await scopesHeader([ApiKeyScope.FUNCTIONS_INVOKE])).toEqual([['X-Api-Key-Scopes', 'functions:invoke']]);

    validateUserApiKeyMock.mockResolvedValue({ isValid: false, reason: 'not_found' });
    expect(await scopesHeader([ApiKeyScope.FUNCTIONS_INVOKE])).toEqual([]);
  });

  it('admits a key that holds a required scope', async () => {
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_GENERATE],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
    expect((await run([ApiKeyScope.AI_GENERATE], makeReq())).passed).toBe(true);
  });

  it('admits and logs a miss while the required scope is staged', async () => {
    process.env[SCOPE_STAGING_ENV_VAR] = ApiKeyScope.AI_GENERATE;
    const req = makeReq();

    expect((await run([ApiKeyScope.AI_GENERATE], req)).passed).toBe(true);
    // The log line is the re-mint backlog, so it must carry the key id.
    expect(req.logger.warn).toHaveBeenCalledWith(
      'API key scope check missed but staged - allowing',
      expect.objectContaining({ keyId: 'key-1', requiredScopes: [ApiKeyScope.AI_GENERATE] })
    );
  });

  it('enforces anyway when the staging list names an unstageable scope', async () => {
    process.env[SCOPE_STAGING_ENV_VAR] = ApiKeyScope.ADMIN;
    const req = makeReq();

    expect((await run([ApiKeyScope.ADMIN], req)).passed).toBe(false);
    expect(req.logger.warn).toHaveBeenCalledWith(
      'Ignoring unstageable or unknown API key scopes in staging list',
      expect.objectContaining({ rejected: [ApiKeyScope.ADMIN] })
    );
  });

  it('admits and logs a legacy key on a route that grandfathers legacy keys', async () => {
    const createdAt = new Date('2026-01-01T00:00:00Z');
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
      createdAt,
    });
    const req = makeReq();
    const next = vi.fn() as unknown as NextFunction;

    await apiKeyAuth([ApiKeyScope.ME_READ], undefined, { grandfatherLegacyKeys: true })(req, makeRes(), next);

    expect(next).toHaveBeenCalled();
    expect(req.logger.info).toHaveBeenCalledWith(
      LEGACY_SCOPE_PASS_LOG,
      expect.objectContaining({ keyId: 'key-1', requiredScopes: [ApiKeyScope.ME_READ] })
    );
    // In-handler checks read the creation date from here to grandfather per method.
    expect(req.apiKeyInfo?.createdAt).toBe(createdAt);
  });

  it('403s the same key on a route that does not grandfather legacy keys', async () => {
    const req = makeReq();
    expect((await run([ApiKeyScope.ME_READ], req)).passed).toBe(false);
    expect(req.logger.info).not.toHaveBeenCalledWith(LEGACY_SCOPE_PASS_LOG, expect.anything());
  });

  it('leaves a scope-less route open to an ordinary key', async () => {
    expect((await run(undefined, makeReq())).passed).toBe(true);
  });

  it('403s a confined key on a scope-less route', async () => {
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.EMBED_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
    const req = makeReq();

    const { passed, error } = await run(undefined, req);
    expect(passed).toBe(false);
    expect(error?.message).toMatch(/Insufficient API key permissions/);
    // No scope would widen a confined key's reach, so none is named.
    expect((error as ForbiddenError).additionalInfo).toEqual({});
    // The gate must reject before the owner is ever loaded - an embed key must not
    // reach a handler as its minter.
    expect(findByIdMock).not.toHaveBeenCalled();
    expect(req.logger.warn).toHaveBeenCalledWith(
      'API key scope check failed',
      expect.objectContaining({ heldScopes: [ApiKeyScope.EMBED_CHAT], requiredScopes: undefined })
    );
  });

  it('admits a confined key on the route that requires its scope', async () => {
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.OVERWATCH_INGEST_WRITE],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
    expect((await run([ApiKeyScope.OVERWATCH_INGEST_WRITE], makeReq())).passed).toBe(true);
  });

  describe('an MCP key (explicitScopeOnly)', () => {
    beforeEach(() => {
      validateUserApiKeyMock.mockResolvedValue({
        isValid: true,
        keyId: 'key-1',
        userId: 'user-1',
        scopes: [ApiKeyScope.ME_READ, ApiKeyScope.READ_NOTEBOOKS],
        explicitScopeOnly: true,
        rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
      });
    });

    it('403s on a scope-less route before the owner is loaded', async () => {
      const { passed, error } = await run(undefined, makeReq());
      expect(passed).toBe(false);
      expect(error).toBeInstanceOf(ForbiddenError);
      expect(findByIdMock).not.toHaveBeenCalled();
    });

    it('403s on a route naming a scope it does not hold, staged or not', async () => {
      process.env[SCOPE_STAGING_ENV_VAR] = ApiKeyScope.READ_FILES;
      expect((await run([ApiKeyScope.READ_FILES], makeReq())).passed).toBe(false);
    });

    it('admits it on a route naming a scope it holds, and marks req.apiKeyInfo', async () => {
      const req = makeReq();
      const { passed } = await run([ApiKeyScope.ME_READ], req);
      expect(passed).toBe(true);
      expect((req as unknown as { apiKeyInfo: { explicitScopeOnly?: boolean } }).apiKeyInfo.explicitScopeOnly).toBe(
        true
      );
    });
  });

  it('403s on a missing alsoRequiredScopes entry even though the OR list matches', async () => {
    const req = makeReq();
    const { passed, error } = await run([ApiKeyScope.AI_CHAT], req, [ApiKeyScope.AI_GENERATE]);
    expect(passed).toBe(false);
    expect(error?.message).toMatch(/Insufficient API key permissions/);
    expect((error as ForbiddenError).additionalInfo).toEqual({
      required_scopes: [ApiKeyScope.AI_CHAT],
      also_required_scopes: [ApiKeyScope.AI_GENERATE],
    });
    expect(req.logger.warn).toHaveBeenCalledWith(
      'API key scope check failed',
      expect.objectContaining({ alsoRequiredScopes: [ApiKeyScope.AI_GENERATE] })
    );
  });

  it('admits once the key holds both the OR match and every alsoRequiredScopes entry', async () => {
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
    expect((await run([ApiKeyScope.AI_CHAT], makeReq(), [ApiKeyScope.AI_GENERATE])).passed).toBe(true);
  });
});

describe('apiKeyAuth preauthorizedLakeIds binding', () => {
  const bindingOf = (req: Request) =>
    (req as Request & { apiKeyInfo?: { preauthorizedLakeIds?: string[] } }).apiKeyInfo?.preauthorizedLakeIds;

  const validation = (extra: Record<string, unknown> = {}) => ({
    isValid: true,
    keyId: 'key-1',
    userId: 'user-1',
    scopes: [ApiKeyScope.AI_CHAT],
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    ...extra,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    findByIdMock.mockResolvedValue({ id: 'user-1', isBanned: false });
  });

  it('copies the key binding from the validation onto req.apiKeyInfo', async () => {
    validateUserApiKeyMock.mockResolvedValue(validation({ preauthorizedLakeIds: ['lake-a'] }));
    const req = makeReq();

    expect((await run(undefined, req)).passed).toBe(true);
    // /api/sessions/create reads this to refuse any lake the key was not bound to at mint time.
    // Dropping it here fails that containment OPEN for every bound key.
    expect(bindingOf(req)).toEqual(['lake-a']);
  });

  it('copies the key owner onto req.apiKeyInfo', async () => {
    validateUserApiKeyMock.mockResolvedValue(validation());
    const req = makeReq();

    expect((await run(undefined, req)).passed).toBe(true);
    expect(req.apiKeyInfo?.userId).toBe('user-1');
  });

  it('sets no session client on the key owner, whatever the request claims', async () => {
    validateUserApiKeyMock.mockResolvedValue(validation());
    const req = makeReq();
    Object.assign(req.headers, { 'x-client-id': 'b4m-host', 'client-id': 'b4m-host' });
    Object.assign(req, { body: { clientId: 'b4m-host', client_id: 'b4m-host' }, query: { clientId: 'b4m-host' } });

    expect((await run(undefined, req)).passed).toBe(true);
    expect(req.user.clientId).toBeNull();
  });

  it('leaves the binding undefined for a key that carries none', async () => {
    validateUserApiKeyMock.mockResolvedValue(validation());
    const req = makeReq();

    expect((await run(undefined, req)).passed).toBe(true);
    expect(bindingOf(req)).toBeUndefined();
  });

  it("puts the trust-adjusted rate limit on req.apiKeyInfo, judged against the key's owner", async () => {
    validateUserApiKeyMock.mockResolvedValue(validation({ billingOwnerType: CreditHolderType.User }));
    resolveUntrustedKeyLimitsMock.mockResolvedValueOnce({
      rateLimit: { requestsPerMinute: 20, requestsPerDay: 1000 },
      ownerUntrusted: true,
    });
    const req = makeReq();

    expect((await run(undefined, req)).passed).toBe(true);
    expect(resolveUntrustedKeyLimitsMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      {
        rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
        billingOwnerType: CreditHolderType.User,
      },
      req
    );
    expect((req as Request & { apiKeyInfo?: { rateLimit?: unknown } }).apiKeyInfo?.rateLimit).toEqual({
      requestsPerMinute: 20,
      requestsPerDay: 1000,
    });
  });
});

describe('apiKeyAuth usage log stamping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findByIdMock.mockResolvedValue({ id: 'user-1', isBanned: false });
  });

  /** Runs the middleware, fires the response 'finish' hook, and returns what was logged. */
  const loggedUsage = async (
    headers: Record<string, string>,
    validationExtra: Record<string, unknown> = {},
    reqExtra: Record<string, unknown> = {},
    requiredScopes?: ApiKeyScope[]
  ) => {
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
      ...validationExtra,
    });
    const req = Object.assign(makeReq(), reqExtra);
    req.headers = { ...req.headers, ...headers };
    const res = makeRes();
    await apiKeyAuth(requiredScopes)(req, res, vi.fn() as unknown as NextFunction);

    const [event, onFinish] = (res.once as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(event).toBe('finish');
    onFinish();
    return vi.mocked(ApiKeyUsageManager.logUsage).mock.calls[0][0];
  };

  it('stamps source cli for the CLI user agent and api otherwise', async () => {
    expect((await loggedUsage({ 'user-agent': 'b4m-cli/1.2.3' })).source).toBe('cli');
    vi.clearAllMocks();
    expect((await loggedUsage({ 'user-agent': 'curl/8.4.0' })).source).toBe('api');
  });

  it('stamps source mcp and the sanitized client name only for an MCP user agent', async () => {
    const mcp = await loggedUsage({ 'user-agent': 'b4m-mcp/claude-code/1.0.0' });
    expect(mcp.source).toBe('mcp');
    expect(mcp.mcpClient).toBe('claude-code');
    vi.clearAllMocks();
    expect((await loggedUsage({ 'user-agent': 'b4m-mcp/bad name/1' })).mcpClient).toBe('unknown');
    vi.clearAllMocks();
    expect((await loggedUsage({ 'user-agent': 'curl/8.4.0' })).mcpClient).toBeUndefined();
  });

  it('logs the route template, never the raw URL or its query string', async () => {
    const logged = await loggedUsage(
      {},
      {},
      { originalUrl: '/api/agents/abc?token=1', query: { id: 'abc', token: '1' } }
    );
    expect(logged.endpoint).toBe('/api/agents/[id]');
    expect(vi.mocked(logEvent).mock.calls[0][0]).toMatchObject({
      metadata: { endpoint: '/api/agents/[id]' },
    });
  });

  it('emits the USED analytics event for an ordinary key', async () => {
    await loggedUsage({});
    expect(logEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logEvent).mock.calls[0][0]).toMatchObject({ type: 'User API Key Used' });
  });

  it('skips the USED analytics event for an ingest key but still logs its usage', async () => {
    const logged = await loggedUsage(
      {},
      { scopes: [ApiKeyScope.OVERWATCH_INGEST_WRITE], productId: 'p1' },
      { method: 'POST', originalUrl: '/api/overwatch/v1/events' },
      [ApiKeyScope.OVERWATCH_INGEST_WRITE]
    );
    expect(logEvent).not.toHaveBeenCalled();
    expect(logged).toMatchObject({ keyId: 'key-1', endpoint: '/api/overwatch/v1/events' });
  });

  it('stamps ownerType organization only for an org-billed key with an organization', async () => {
    const orgBilled = { billingOwnerType: CreditHolderType.Organization, organizationId: 'org-1' };
    expect((await loggedUsage({}, orgBilled)).ownerType).toBe(CreditHolderType.Organization);
    vi.clearAllMocks();
    expect((await loggedUsage({}, { billingOwnerType: CreditHolderType.Organization })).ownerType).toBe(
      CreditHolderType.User
    );
    vi.clearAllMocks();
    expect((await loggedUsage({})).ownerType).toBe(CreditHolderType.User);
    vi.clearAllMocks();
    expect(
      (await loggedUsage({}, { billingOwnerType: CreditHolderType.User, organizationId: 'org-1' })).ownerType
    ).toBe(CreditHolderType.User);
  });
});

describe('apiKeyAuth blocked owner log', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
  });

  it.each([
    ['banned', { id: 'user-1', isBanned: true }, 'This account is suspended'],
    [
      'suspended',
      { id: 'user-1', moderation: { status: 'suspended' } },
      /suspended for repeated content-policy violations/,
    ],
    ['disputePending', { id: 'user-1', disputePending: true }, /on hold pending a payment review/],
    ['ownerNotFound', null, 'User not found or banned'],
  ])('logs and rejects a %s owner', async (reason, owner, message) => {
    findByIdMock.mockResolvedValue(owner);
    const req = makeReq();
    const { passed, error } = await run(undefined, req);
    expect(passed).toBe(false);
    expect(error?.message).toMatch(message);
    const call = req.logger.warn.mock.calls.find(([msg]) => msg === 'API key rejected: owner account blocked');
    expect(call?.[1]).toMatchObject({
      keyId: 'key-1',
      userId: 'user-1',
      endpoint: '/api/v1/sessions',
      blockReasons: [reason],
    });
    expect(JSON.stringify(call)).not.toContain(KEY);
  });

  it('does not log for an active owner', async () => {
    findByIdMock.mockResolvedValue({ id: 'user-1', isBanned: false });
    const req = makeReq();
    expect((await run(undefined, req)).passed).toBe(true);
    expect(req.logger.warn).not.toHaveBeenCalledWith('API key rejected: owner account blocked', expect.anything());
  });
});

describe('apiKeyAuth infrastructure failures', () => {
  /** The driver's shape for a dropped socket, matched by name like the real one. */
  const networkError = () =>
    Object.assign(new Error('This socket has been ended by the other party'), { name: 'MongoNetworkError' });

  beforeEach(() => {
    vi.clearAllMocks();
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });
    findByIdMock.mockResolvedValue({ id: 'user-1', isBanned: false });
  });

  it('503s when the key lookup loses its database connection', async () => {
    validateUserApiKeyMock.mockRejectedValue(networkError());
    const { error } = await run(undefined, makeReq());
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect((error as ServiceUnavailableError).additionalInfo).toMatchObject({ retryAfter: expect.any(Number) });
  });

  it('503s when the owner lookup loses its database connection', async () => {
    findByIdMock.mockRejectedValue(networkError());
    const { error } = await run(undefined, makeReq());
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('500s any other unexpected error without echoing its message to the caller', async () => {
    const unexpected = Object.assign(new Error('unexpected'), { name: 'MongoServerError' });
    validateUserApiKeyMock.mockRejectedValue(unexpected);
    const req = makeReq();
    const { error } = await run(undefined, req);
    expect(error).toBeInstanceOf(InternalServerError);
    expect(error?.message).toBe('Authentication failed');
    expect(req.logger.warn).toHaveBeenCalledWith('API key authentication error', unexpected);
    expect(req.logger.error).not.toHaveBeenCalled();
  });

  it('still 401s an unknown key', async () => {
    validateUserApiKeyMock.mockResolvedValue({ isValid: false, reason: 'not_found' });
    const { error } = await run(undefined, makeReq());
    expect(error).toBeInstanceOf(UnauthorizedError);
    expect(error?.message).toBe('Invalid API key');
  });
});

describe('apiKeyAuth admin role', () => {
  const keyWith = (scopes: ApiKeyScope[]) =>
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'admin-1',
      scopes,
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    });

  beforeEach(() => {
    vi.clearAllMocks();
    findByIdMock.mockResolvedValue({ id: 'admin-1', isBanned: false, isAdmin: true });
  });

  it('treats the owner as a regular user when the key lacks the admin scope', async () => {
    keyWith([ApiKeyScope.AI_CHAT]);
    const req = makeReq();

    expect((await run(undefined, req)).passed).toBe(true);
    expect(req.user?.isAdmin).toBe(false);
  });

  it('judges the trust rate limit against the stored admin role, not the withheld one', async () => {
    keyWith([ApiKeyScope.AI_CHAT]);
    const seenIsAdmin: boolean[] = [];
    resolveUntrustedKeyLimitsMock.mockImplementationOnce(async (owner: unknown, key: { rateLimit: unknown }) => {
      seenIsAdmin.push((owner as { isAdmin?: boolean }).isAdmin === true);
      return { rateLimit: key.rateLimit, ownerUntrusted: false };
    });
    const req = makeReq();

    expect((await run(undefined, req)).passed).toBe(true);
    expect(seenIsAdmin).toEqual([true]);
    expect(req.apiKeyInfo?.ownerUntrusted).toBe(false);
    expect(req.user?.isAdmin).toBe(false);
  });

  it('keeps the admin role for a key holding the admin scope', async () => {
    keyWith([ApiKeyScope.ADMIN]);
    const req = makeReq();

    expect((await run(undefined, req)).passed).toBe(true);
    expect(req.user?.isAdmin).toBe(true);
  });

  it('leaves a session-authenticated admin alone', async () => {
    const req = makeReq();
    req.user = { id: 'admin-1', isAdmin: true } as unknown as Request['user'];

    expect((await run(undefined, req)).passed).toBe(true);
    expect(req.user?.isAdmin).toBe(true);
    expect(validateUserApiKeyMock).not.toHaveBeenCalled();
  });
});

describe('apiKeyAuth paid-only access switch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
      billingOwnerType: CreditHolderType.Organization,
      organizationId: 'org-1',
    });
    findByIdMock.mockResolvedValue({ id: 'user-1', isBanned: false, isAdmin: true });
  });

  it('403s an existing key whose owner the setting denies, and logs without the raw key', async () => {
    isApiKeyAccessAllowedMock.mockResolvedValueOnce(false);
    const req = makeReq();
    const { passed, error } = await run(undefined, req);

    expect(passed).toBe(false);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(error?.message).toBe('API keys require an active paid subscription');
    expect(req.user).toBeUndefined();
    expect(resolveUntrustedKeyLimitsMock).not.toHaveBeenCalled();
    const call = req.logger.warn.mock.calls.find(
      ([msg]) => msg === 'API key rejected: apiKeyAccess setting denies this owner'
    );
    expect(call?.[1]).toMatchObject({ keyId: 'key-1', userId: 'user-1' });
    expect(JSON.stringify(call)).not.toContain(KEY);
  });

  it('applies the trust ceiling after paid access succeeds', async () => {
    validateUserApiKeyMock.mockResolvedValueOnce({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
      billingOwnerType: CreditHolderType.User,
    });
    findByIdMock.mockResolvedValueOnce({ id: 'user-1', isBanned: false, emailVerified: false });
    const clamped = { requestsPerMinute: 3, requestsPerDay: 1000 };
    resolveUntrustedKeyLimitsMock.mockResolvedValueOnce({ rateLimit: clamped, ownerUntrusted: true });
    const req = makeReq();

    expect((await run(undefined, req)).passed).toBe(true);
    expect(req.apiKeyInfo?.rateLimit).toEqual(clamped);
    expect(isApiKeyAccessAllowedMock.mock.invocationCallOrder[0]).toBeLessThan(
      resolveUntrustedKeyLimitsMock.mock.invocationCallOrder[0]!
    );
  });

  it('checks the owner before the admin role is withheld, with the key billing owner', async () => {
    let isAdminAtCheck: boolean | undefined;
    isApiKeyAccessAllowedMock.mockImplementationOnce(async user => {
      isAdminAtCheck = (user as { isAdmin?: boolean }).isAdmin;
      return true;
    });
    const req = makeReq();
    expect((await run(undefined, req)).passed).toBe(true);
    expect(isAdminAtCheck).toBe(true);
    expect(isApiKeyAccessAllowedMock).toHaveBeenCalledWith(
      expect.anything(),
      {
        billingOwnerType: CreditHolderType.Organization,
        organizationId: 'org-1',
        createdByUserId: undefined,
      },
      req
    );
  });

  it('forwards trusted admin provisioning provenance to the gate without granting admin authority', async () => {
    validateUserApiKeyMock.mockResolvedValueOnce({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: [ApiKeyScope.AI_CHAT],
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
      createdByUserId: 'admin-provisioner',
    });
    findByIdMock.mockResolvedValueOnce({ id: 'user-1', isBanned: false, isAdmin: false });
    const req = makeReq();
    expect((await run(undefined, req)).passed).toBe(true);
    expect(isApiKeyAccessAllowedMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'user-1', isAdmin: false }),
      expect.objectContaining({ createdByUserId: 'admin-provisioner' }),
      req
    );
    expect(req.user?.isAdmin).toBe(false);
  });

  it('fails closed with a 5xx, not a pass, when the access check cannot read', async () => {
    isApiKeyAccessAllowedMock.mockRejectedValueOnce(new Error('db down'));
    const { passed, error } = await run(undefined, makeReq());
    expect(passed).toBe(false);
    expect(error).toBeInstanceOf(InternalServerError);
  });
});

describe('apiKeyAuth per-scope paid switch on an MCP key', () => {
  const MIXED_SCOPES = [
    ApiKeyScope.ME_READ,
    ApiKeyScope.READ_NOTEBOOKS,
    ApiKeyScope.AI_CHAT,
    ApiKeyScope.DATALAKE_QUERY,
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('APP_URL', '');
    // An MCP key minted while the owner paid, with spending scopes and a public ceiling.
    validateUserApiKeyMock.mockResolvedValue({
      isValid: true,
      keyId: 'key-1',
      userId: 'user-1',
      scopes: MIXED_SCOPES,
      rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
      billingOwnerType: CreditHolderType.User,
      explicitScopeOnly: true,
      exposureCeiling: 'public',
    });
    findByIdMock.mockResolvedValue({ id: 'user-1', isBanned: false });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('admits a paying owner on a billed route', async () => {
    expect((await run([ApiKeyScope.READ_NOTEBOOKS], makeReq(), undefined, { spendsCredits: true })).passed).toBe(true);
  });

  it('keeps every scope and the ceiling for a paying owner', async () => {
    const req = makeReq();
    expect((await run([ApiKeyScope.AI_CHAT], req)).passed).toBe(true);
    expect(req.apiKeyInfo?.scopes).toEqual(MIXED_SCOPES);
    expect(req.apiKeyInfo?.exposureCeiling).toBe('public');
  });

  describe('after the owner downgrades', () => {
    beforeEach(() => {
      isApiKeyAccessAllowedMock.mockResolvedValue(false);
      unpaidMcpTierMock.mockReturnValue('nonSpending');
    });

    afterEach(() => {
      isApiKeyAccessAllowedMock.mockResolvedValue(true);
      unpaidMcpTierMock.mockReturnValue('none');
    });

    it.each([ApiKeyScope.AI_CHAT, ApiKeyScope.DATALAKE_QUERY])(
      'refuses a %s route with the upgrade link',
      async scope => {
        const req = makeReq();
        const { passed, error } = await run([scope], req);
        expect(passed).toBe(false);
        expect(error).toBeInstanceOf(ForbiddenError);
        expect((error as ForbiddenError).additionalInfo).toEqual({ paid_scopes: [scope], upgrade_url: '/subscribe' });
        expect(req.user).toBeUndefined();
      }
    );

    it('refuses a billed route even when a non-spending scope matches, with the upgrade link', async () => {
      const req = makeReq();
      const { passed, error } = await run([ApiKeyScope.READ_NOTEBOOKS], req, undefined, { spendsCredits: true });
      expect(passed).toBe(false);
      expect(error).toBeInstanceOf(ForbiddenError);
      expect(error?.message).toBe('This endpoint spends credits and requires an active paid subscription');
      expect((error as ForbiddenError).additionalInfo).toEqual({ upgrade_url: '/subscribe' });
      expect(req.user).toBeUndefined();
    });

    it('advertises only the narrowed scopes on a paid-scope refusal', async () => {
      const req = makeReq();
      const res = makeRes();
      const next = vi.fn() as unknown as NextFunction;
      await expect(apiKeyAuth([ApiKeyScope.AI_CHAT])(req, res, next)).rejects.toBeInstanceOf(ForbiddenError);
      expect(vi.mocked(res.setHeader)).toHaveBeenLastCalledWith('X-Api-Key-Scopes', 'me:read,notebooks:read');
    });

    it('still serves a non-spending route, narrowed to its non-spending scopes at a private ceiling', async () => {
      const req = makeReq();
      const res = makeRes();
      const next = vi.fn() as unknown as NextFunction;
      await apiKeyAuth([ApiKeyScope.ME_READ])(req, res, next);
      expect(next).toHaveBeenCalled();
      expect(req.apiKeyInfo?.scopes).toEqual([ApiKeyScope.ME_READ, ApiKeyScope.READ_NOTEBOOKS]);
      expect(req.apiKeyInfo?.exposureCeiling).toBe('private');
      expect(vi.mocked(res.setHeader)).toHaveBeenLastCalledWith('X-Api-Key-Scopes', 'me:read,notebooks:read');
    });

    it('refuses a route that also requires a spending scope', async () => {
      const { passed, error } = await run([ApiKeyScope.ME_READ], makeReq(), [ApiKeyScope.AI_CHAT]);
      expect(passed).toBe(false);
      expect((error as ForbiddenError).additionalInfo).toMatchObject({ paid_scopes: [ApiKeyScope.AI_CHAT] });
    });

    it('still denies a route that names no scope', async () => {
      const { passed, error } = await run(undefined, makeReq());
      expect(passed).toBe(false);
      expect(error?.message).toMatch(/Insufficient API key permissions/);
    });

    it('refuses an exchange key outright and records the refusal', async () => {
      validateUserApiKeyMock.mockResolvedValueOnce({
        isValid: true,
        keyId: 'key-1',
        userId: 'user-1',
        scopes: [ApiKeyScope.ME_READ],
        rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
        billingOwnerType: CreditHolderType.User,
        explicitScopeOnly: true,
        oauthExchangeClientId: 'client-1',
      });
      const { passed, error } = await run([ApiKeyScope.ME_READ], makeReq());
      expect(passed).toBe(false);
      expect(error?.message).toBe('API keys require an active paid subscription');
      expect(recordSideAppRefusalMock).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'subscription_required' })
      );
    });

    it('hands the tier resolver the key MCP flag and billing owner', async () => {
      await run([ApiKeyScope.ME_READ], makeReq());
      expect(isApiKeyAccessAllowedMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ explicitScopeOnly: true, billingOwnerType: CreditHolderType.User }),
        expect.anything()
      );
    });

    it('refuses a non-MCP key outright', async () => {
      validateUserApiKeyMock.mockResolvedValueOnce({
        isValid: true,
        keyId: 'key-1',
        userId: 'user-1',
        scopes: [ApiKeyScope.ME_READ],
        rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
        billingOwnerType: CreditHolderType.User,
      });
      const { passed, error } = await run([ApiKeyScope.ME_READ], makeReq());
      expect(passed).toBe(false);
      expect(error?.message).toBe('API keys require an active paid subscription');
      expect((error as ForbiddenError).additionalInfo).toEqual({ upgrade_url: '/subscribe' });
    });
  });
});

describe('apiKeyAuth suspended owner', () => {
  const ownerQuery = (owner: unknown) => ({ select: () => ({ lean: () => Promise.resolve(owner) }) });

  beforeEach(() => {
    vi.clearAllMocks();
    validateUserApiKeyMock.mockResolvedValue({ isValid: false, reason: 'not_found' });
  });

  it('answers a key that suspension disabled with the owner account_suspended notice', async () => {
    findOwnerOfDisabledUserApiKeyMock.mockResolvedValue('user-1');
    findByIdMock.mockReturnValue(ownerQuery({ isBanned: true, suspensionReasonCategory: 'automated_misuse' }));

    const { passed, error } = await run([ApiKeyScope.AI_CHAT], makeReq());

    expect(passed).toBe(false);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as ForbiddenError).additionalInfo).toMatchObject({
      errorCode: 'account_suspended',
      suspension: { reason_category: 'automated_misuse' },
    });
  });

  it('keeps the plain 401 when the disabled key belongs to an account in good standing', async () => {
    findOwnerOfDisabledUserApiKeyMock.mockResolvedValue('user-1');
    findByIdMock.mockReturnValue(ownerQuery({ isBanned: false }));

    const { error } = await run([ApiKeyScope.AI_CHAT], makeReq());

    expect(error).toBeInstanceOf(UnauthorizedError);
    expect(error?.message).toBe('Invalid API key');
  });

  it('keeps the plain 401 when no disabled key matches or the lookup fails', async () => {
    findOwnerOfDisabledUserApiKeyMock.mockResolvedValueOnce(null);
    expect((await run([ApiKeyScope.AI_CHAT], makeReq())).error?.message).toBe('Invalid API key');

    findOwnerOfDisabledUserApiKeyMock.mockRejectedValueOnce(new Error('db down'));
    expect((await run([ApiKeyScope.AI_CHAT], makeReq())).error?.message).toBe('Invalid API key');
    expect(findByIdMock).not.toHaveBeenCalled();
  });

  it('does not look up an owner for a key refused for another reason', async () => {
    validateUserApiKeyMock.mockResolvedValue({ isValid: false, reason: 'expired' });

    await run([ApiKeyScope.AI_CHAT], makeReq());

    expect(findOwnerOfDisabledUserApiKeyMock).not.toHaveBeenCalled();
  });
});

describe('apiKeyAuth with an expired MCP key', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    validateUserApiKeyMock.mockResolvedValue({ isValid: false, reason: 'not_found' });
    findOwnerOfDisabledUserApiKeyMock.mockResolvedValue(null);
    isExpiredExplicitScopeOnlyKeyMock.mockResolvedValue(false);
  });

  it('answers a matching expired MCP key with api_key_expired and a renewal link', async () => {
    isExpiredExplicitScopeOnlyKeyMock.mockResolvedValue(true);
    vi.stubEnv('APP_URL', 'https://app.example.com');
    try {
      const { passed, error } = await run([ApiKeyScope.ME_READ], makeReq());
      expect(passed).toBe(false);
      expect(error).toBeInstanceOf(UnauthorizedError);
      expect(error?.message).toBe('API key expired');
      expect(isExpiredExplicitScopeOnlyKeyMock).toHaveBeenCalledWith(KEY, expect.anything());
      expect((error as UnauthorizedError).additionalInfo).toEqual({
        errorCode: 'api_key_expired',
        renewal: { renew_url: 'https://app.example.com/profile?tab=api-keys' },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('omits the renewal link when the deployment has no app URL', async () => {
    isExpiredExplicitScopeOnlyKeyMock.mockResolvedValue(true);
    vi.stubEnv('APP_URL', '');
    try {
      const { error } = await run([ApiKeyScope.ME_READ], makeReq());
      expect((error as UnauthorizedError).additionalInfo).toEqual({ errorCode: 'api_key_expired' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps the generic 401 for any other unknown key', async () => {
    const { error } = await run([ApiKeyScope.ME_READ], makeReq());
    expect(error).toBeInstanceOf(UnauthorizedError);
    expect(error?.message).toBe('Invalid API key');
  });

  it('keeps the generic 401 when the lookup fails', async () => {
    isExpiredExplicitScopeOnlyKeyMock.mockRejectedValue(new Error('db down'));
    const { error } = await run([ApiKeyScope.ME_READ], makeReq());
    expect(error?.message).toBe('Invalid API key');
  });
});

describe('apiKeyAuth with an exchange key', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env[SCOPE_STAGING_ENV_VAR];
    findByIdMock.mockResolvedValue({ id: 'user-1', isBanned: false });
  });

  const keyWith = (extra: Record<string, unknown>) => ({
    isValid: true,
    keyId: 'key-1',
    userId: 'user-1',
    scopes: [ApiKeyScope.AI_GENERATE, ApiKeyScope.ME_READ],
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    ...extra,
  });

  it('judges the exchange client and puts its unpaid account limits on req.apiKeyInfo', async () => {
    const unpaidAccountLimits = { requestsPerMinute: 5, requestsPerDay: 50, tokensPerMinute: 300, maxConcurrent: 1 };
    validateUserApiKeyMock.mockResolvedValue(keyWith({ oauthExchangeClientId: 'client-1' }));
    resolveUntrustedKeyLimitsMock.mockResolvedValueOnce({
      rateLimit: { requestsPerMinute: 5, requestsPerDay: 50 },
      ownerUntrusted: true,
      unpaidAccountLimits,
    });
    const req = makeReq();
    expect((await run([ApiKeyScope.ME_READ], req)).passed).toBe(true);
    expect(resolveUntrustedKeyLimitsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ oauthExchangeClientId: 'client-1' }),
      req
    );
    expect(
      (req as unknown as { apiKeyInfo: { unpaidAccountLimits?: unknown } }).apiKeyInfo.unpaidAccountLimits
    ).toEqual(unpaidAccountLimits);
  });

  it('refuses it on a scope-less route', async () => {
    validateUserApiKeyMock.mockResolvedValue(keyWith({ oauthExchangeClientId: 'client-1' }));
    const { passed, error } = await run(undefined, makeReq());
    expect(passed).toBe(false);
    expect(error).toBeInstanceOf(ForbiddenError);
  });

  it('admits it on a route that declares one of its scopes and exposes the marker', async () => {
    validateUserApiKeyMock.mockResolvedValue(keyWith({ oauthExchangeClientId: 'client-1' }));
    const req = makeReq();
    expect((await run([ApiKeyScope.ME_READ], req)).passed).toBe(true);
    expect(
      (req as unknown as { apiKeyInfo: { oauthExchangeClientId?: string } }).apiKeyInfo.oauthExchangeClientId
    ).toBe('client-1');
  });

  it('passes the exchange client to the gate, so a starter-only owner is admitted only for that key', async () => {
    const admitsOnlyExchange = async (_user: unknown, billing?: unknown) =>
      !!(billing as { oauthExchangeClientId?: string } | undefined)?.oauthExchangeClientId;
    isApiKeyAccessAllowedMock.mockImplementationOnce(admitsOnlyExchange).mockImplementationOnce(admitsOnlyExchange);
    validateUserApiKeyMock.mockResolvedValue(keyWith({ oauthExchangeClientId: 'client-1' }));
    expect((await run([ApiKeyScope.ME_READ], makeReq())).passed).toBe(true);
    expect(isApiKeyAccessAllowedMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ oauthExchangeClientId: 'client-1' }),
      expect.anything()
    );

    validateUserApiKeyMock.mockResolvedValue(keyWith({}));
    const { passed, error } = await run([ApiKeyScope.ME_READ], makeReq());
    expect(passed).toBe(false);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(isApiKeyAccessAllowedMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ oauthExchangeClientId: undefined }),
      expect.anything()
    );
  });

  it('still admits a personal key with the same scopes on a scope-less route', async () => {
    validateUserApiKeyMock.mockResolvedValue(keyWith({}));
    expect((await run(undefined, makeReq())).passed).toBe(true);
  });

  describe('refusal records', () => {
    it('records a scope refusal as verified with the exchange client, and logs the client', async () => {
      validateUserApiKeyMock.mockResolvedValue(
        keyWith({ oauthExchangeClientId: 'client-1', scopes: [ApiKeyScope.ME_READ] })
      );
      const req = makeReq();
      expect((await run([ApiKeyScope.AI_GENERATE], req)).passed).toBe(false);
      expect(recordSideAppRefusalMock).toHaveBeenCalledTimes(1);
      expect(recordSideAppRefusalMock).toHaveBeenCalledWith({
        verified: true,
        clientId: 'client-1',
        stage: 'use',
        reason: 'insufficient_scope',
        status: 403,
        userId: 'user-1',
        keyId: 'key-1',
        endpoint: expect.any(String),
      });
      const call = req.logger.warn.mock.calls.find(([msg]) => msg === 'API key scope check failed');
      expect(call?.[1]).toMatchObject({ oauthClientId: 'client-1' });
    });

    it('records an access-gate refusal as verified with the exchange client', async () => {
      validateUserApiKeyMock.mockResolvedValue(keyWith({ oauthExchangeClientId: 'client-1' }));
      isApiKeyAccessAllowedMock.mockResolvedValueOnce(false);
      const req = makeReq();
      expect((await run([ApiKeyScope.ME_READ], req)).passed).toBe(false);
      expect(recordSideAppRefusalMock).toHaveBeenCalledTimes(1);
      expect(recordSideAppRefusalMock).toHaveBeenCalledWith(
        expect.objectContaining({
          verified: true,
          clientId: 'client-1',
          stage: 'use',
          reason: 'subscription_required',
          keyId: 'key-1',
        })
      );
      const call = req.logger.warn.mock.calls.find(([msg]) => String(msg).includes('apiKeyAccess setting denies'));
      expect(call?.[1]).toMatchObject({ oauthClientId: 'client-1' });
    });

    it('records nothing for a personal key refused on scope or access', async () => {
      validateUserApiKeyMock.mockResolvedValue(keyWith({ scopes: [ApiKeyScope.ME_READ] }));
      expect((await run([ApiKeyScope.AI_GENERATE], makeReq())).passed).toBe(false);
      validateUserApiKeyMock.mockResolvedValue(keyWith({}));
      isApiKeyAccessAllowedMock.mockResolvedValueOnce(false);
      expect((await run([ApiKeyScope.ME_READ], makeReq())).passed).toBe(false);
      expect(recordSideAppRefusalMock).not.toHaveBeenCalled();
    });
  });

  describe('on a grandfathering route that declares ai:generate', () => {
    const grandfathering = { grandfatherLegacyKeys: true };

    it('admits an exchange key holding ai:generate', async () => {
      validateUserApiKeyMock.mockResolvedValue(keyWith({ oauthExchangeClientId: 'client-1' }));
      expect((await run([ApiKeyScope.AI_GENERATE], makeReq(), undefined, grandfathering)).passed).toBe(true);
    });

    it('refuses an exchange key holding only me:read', async () => {
      validateUserApiKeyMock.mockResolvedValue(
        keyWith({ oauthExchangeClientId: 'client-1', scopes: [ApiKeyScope.ME_READ] })
      );
      const { passed, error } = await run([ApiKeyScope.AI_GENERATE], makeReq(), undefined, grandfathering);
      expect(passed).toBe(false);
      expect(error).toBeInstanceOf(ForbiddenError);
    });

    it('admits a legacy ordinary key that lacks ai:generate', async () => {
      validateUserApiKeyMock.mockResolvedValue(
        keyWith({ scopes: [ApiKeyScope.AI_CHAT], createdAt: new Date('2026-01-01T00:00:00Z') })
      );
      expect((await run([ApiKeyScope.AI_GENERATE], makeReq(), undefined, grandfathering)).passed).toBe(true);
    });

    it('refuses an ordinary key created after the legacy cutoff that lacks ai:generate', async () => {
      validateUserApiKeyMock.mockResolvedValue(keyWith({ scopes: [ApiKeyScope.AI_CHAT], createdAt: new Date() }));
      const { passed, error } = await run([ApiKeyScope.AI_GENERATE], makeReq(), undefined, grandfathering);
      expect(passed).toBe(false);
      expect(error).toBeInstanceOf(ForbiddenError);
    });
  });
});

describe('apiKeyAuth org key reach', () => {
  const ORG_ID = 'org-1';
  const grants = [{ resourceType: 'group', resourceId: 'g1', permission: 'read' }];
  const reach = { organizationId: ORG_ID, readGroupIds: ['g1'], dataLakeOrgIds: [] as string[] };

  const validation = (extra: Record<string, unknown>) => ({
    isValid: true,
    keyId: 'key-1',
    userId: 'user-1',
    scopes: [ApiKeyScope.AI_CHAT],
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
    ...extra,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env[SCOPE_STAGING_ENV_VAR];
    resolveOrgApiKeyReachMock.mockResolvedValue(reach);
  });

  it("attaches the resolved reach for an org key on that org's service account", async () => {
    validateUserApiKeyMock.mockResolvedValue(validation({ orgOwnedGrants: grants, organizationId: ORG_ID }));
    findByIdMock.mockResolvedValue({
      id: 'user-1',
      isBanned: false,
      isSystem: true,
      serviceAccountOrganizationId: ORG_ID,
    });
    const req = makeReq();

    expect((await run([ApiKeyScope.AI_CHAT], req)).passed).toBe(true);

    expect(resolveOrgApiKeyReachMock).toHaveBeenCalledWith(ORG_ID, grants);
    expect(orgApiKeyReachOf((req as unknown as { user: object }).user)).toEqual(reach);
  });

  it("attaches nothing when the resolved user is not that org's service account", async () => {
    validateUserApiKeyMock.mockResolvedValue(validation({ orgOwnedGrants: grants, organizationId: ORG_ID }));
    findByIdMock.mockResolvedValue({
      id: 'user-1',
      isBanned: false,
      isSystem: true,
      serviceAccountOrganizationId: 'another-org',
    });
    const req = makeReq();

    expect((await run([ApiKeyScope.AI_CHAT], req)).passed).toBe(true);

    expect(resolveOrgApiKeyReachMock).not.toHaveBeenCalled();
    expect(orgApiKeyReachOf((req as unknown as { user: object }).user)).toBeUndefined();
  });

  it('attaches nothing for an ordinary key', async () => {
    validateUserApiKeyMock.mockResolvedValue(validation({}));
    findByIdMock.mockResolvedValue({ id: 'user-1', isBanned: false });
    const req = makeReq();

    expect((await run([ApiKeyScope.AI_CHAT], req)).passed).toBe(true);

    expect(resolveOrgApiKeyReachMock).not.toHaveBeenCalled();
    expect(orgApiKeyReachOf((req as unknown as { user: object }).user)).toBeUndefined();
  });
});
