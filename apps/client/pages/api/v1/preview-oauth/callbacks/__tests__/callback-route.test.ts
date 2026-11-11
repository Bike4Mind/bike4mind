import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Logger } from '@bike4mind/observability';
import type { Request, Response } from 'express';
import { ApiKeyScope, ApiKeyStatus, CreditHolderType, ConflictError, NotFoundError } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  key: {} as Record<string, unknown>,
  owner: {} as Record<string, unknown>,
  presence: vi.fn(),
  mutation: vi.fn(),
  append: vi.fn(),
  counter: vi.fn(),
  findKey: vi.fn(),
  findOwner: vi.fn(),
  policy: {
    clientId: 'b4m_sample_1234abcd',
    ownerUserId: '65b000000000000000000001',
    hostPrefix: 'sample-pr-',
    hostSuffix: '.apps.example.test',
    callbackPath: '/api/auth/callback/provider',
  } as Record<string, string> | null,
}));

vi.mock('@bike4mind/database', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database')>()),
  connectDB: vi.fn().mockResolvedValue(undefined),
  User: { findById: h.findOwner, updateOne: async () => ({}) },
  getOAuthCallbackPresence: h.presence,
  adminAuditLogRepository: { append: h.append },
  adminSettingsRepository: { findAll: async () => [], findBySettingNames: async () => [] },
  blockedIPRepository: { listActiveAllScope: async () => [] },
  cacheRepository: { tryIncrementWithinLimitFixedWindow: h.counter },
}));
vi.mock('@bike4mind/database/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/auth')>()),
  userApiKeyRepository: { findActiveByKeyPrefix: h.findKey, updateLastUsed: async () => {} },
}));
vi.mock('@bike4mind/server-utils/oauth/previewOAuthCallbackService', () => ({
  mutatePreviewOAuthCallback: h.mutation,
}));
vi.mock('@bike4mind/server-utils/utils/config', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/config')>()),
  get previewOAuthCallbackPolicy() {
    return h.policy;
  },
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/server-utils/services/gears/toolGearObserver', () => ({ registerToolGearObserver: vi.fn() }));
vi.unmock('@server/middlewares/defaultWriteRateLimit');
vi.unmock('@server/middlewares/checkBlockedIP');
vi.unmock('@server/utils/apiKeyAccessGate');

const { default: handler } = await import('../[prNumber]');
const TOKEN = 'b4m_live_0123456789abcdef0123456789abcdef';
const SECRET = 'SENTINEL_UNRELATED_CLIENT_SECRET';
const CLIENT_ID = 'b4m_sample_1234abcd';
const logError = vi.spyOn(Logger.prototype, 'error');
const logWarn = vi.spyOn(Logger.prototype, 'warn');
const OWNER_ID = '65b000000000000000000001';
const CALLBACK = 'https://sample-pr-340.apps.example.test/api/auth/callback/provider';

async function run(
  method = 'GET',
  options: { query?: Record<string, unknown>; body?: unknown; url?: string; token?: string | null; user?: unknown } = {}
) {
  const { req, res } = createMocks(
    {
      method: method as 'GET',
      url: options.url ?? '/api/v1/preview-oauth/callbacks/340',
      headers: {
        ...(options.token !== null && { 'x-api-key': options.token ?? TOKEN }),
        'x-request-id': 'callback-test-request',
        'x-github-repository': 'forged/repository',
      },
      query: { prNumber: '340', ...options.query },
      body: options.body,
    },
    { eventEmitter: EventEmitter }
  );
  if (options.user) Object.assign(req, { user: options.user });
  await handler(req as unknown as Request, res as unknown as Response);
  return { req: req as unknown as Request, res, body: res._getJSONData() };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.policy = {
    clientId: CLIENT_ID,
    ownerUserId: OWNER_ID,
    hostPrefix: 'sample-pr-',
    hostSuffix: '.apps.example.test',
    callbackPath: '/api/auth/callback/provider',
  };
  h.key = {
    id: 'key-1',
    userId: OWNER_ID,
    keyDigest: createHash('sha256').update(TOKEN).digest('hex'),
    status: ApiKeyStatus.ACTIVE,
    scopes: [ApiKeyScope.OAUTH_CALLBACKS_WRITE],
    billingOwnerType: CreditHolderType.User,
    oauthCallbackClientId: CLIENT_ID,
    expiresAt: new Date(Date.now() + 60_000),
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  };
  h.owner = {
    id: OWNER_ID,
    isAdmin: true,
    lastCreditsPurchasedAt: new Date(),
    username: 'sample',
    name: 'Sample',
    email: 'sample@example.test',
    aupAcceptedVersion: '1',
    tosAcceptedVersion: '1',
  };
  h.findKey.mockImplementation(async () => h.key);
  h.findOwner.mockImplementation(async () => ({ ...h.owner }));
  h.presence.mockResolvedValue(true);
  h.append.mockResolvedValue({ id: 'audit-1' });
  h.counter.mockResolvedValue({ success: true, count: 1, expiresAt: new Date(Date.now() + 60_000) });
  h.mutation.mockImplementation(async (input, audit) => {
    const result = {
      clientDbId: '65b000000000000000000003',
      clientId: input.clientId,
      present: input.operation === 'put',
      changed: true,
      secretHash: SECRET,
      redirectUris: [SECRET],
    };
    const receipt = await audit(result);
    return { ...result, auditId: receipt.id };
  });
});

afterEach(() => {
  expect(JSON.stringify([logError.mock.calls, logWarn.mock.calls])).not.toContain(SECRET);
  expect(JSON.stringify([logError.mock.calls, logWarn.mock.calls])).not.toContain(TOKEN);
});

describe('preview callback route through real baseApi, auth, contracts and limiter', () => {
  it('GET reads only the bound presence and projects its exact response', async () => {
    const { req, res, body } = await run();
    expect(res.statusCode).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('no-store');
    expect(res.getHeader('X-Request-ID')).toBe('callback-test-request');
    expect(h.presence).toHaveBeenCalledWith(CLIENT_ID, CALLBACK);
    expect(body).toEqual({
      clientId: CLIENT_ID,
      callbackUri: CALLBACK,
      prNumber: '340',
      present: true,
      changed: false,
      requestId: 'callback-test-request',
      observedAt: expect.any(String),
    });
    expect(req.user.isAdmin).toBe(false);
    expect(req.apiKeyInfo).toMatchObject({ keyId: 'key-1', oauthCallbackClientId: CLIENT_ID });
    expect(h.counter).toHaveBeenCalledWith('api-key-rate-limit:key-1:minute', 60, 60_000);
    expect(h.counter).toHaveBeenCalledWith('api-key-rate-limit:key-1:day', 1000, 86_400_000);
    expect(h.mutation).not.toHaveBeenCalled();
  });

  it.each(['PUT', 'DELETE'])(
    '%s uses strict audit from authenticated request and whitelists the receipt',
    async method => {
      const { res, body } = await run(method);
      expect(res.statusCode).toBe(200);
      expect(body).toEqual({
        clientId: CLIENT_ID,
        callbackUri: CALLBACK,
        prNumber: '340',
        present: method === 'PUT',
        changed: true,
        requestId: 'callback-test-request',
        observedAt: expect.any(String),
        auditId: 'audit-1',
      });
      expect(h.mutation).toHaveBeenCalledWith(
        { clientId: CLIENT_ID, callbackUri: CALLBACK, operation: method === 'PUT' ? 'put' : 'delete' },
        expect.any(Function)
      );
      expect(h.append).toHaveBeenCalledWith(
        expect.objectContaining({
          action: method === 'PUT' ? 'oauth_client.preview_callback_added' : 'oauth_client.preview_callback_removed',
          actor: expect.objectContaining({ kind: 'apiKey', apiKeyId: 'key-1', userId: OWNER_ID }),
          target: expect.objectContaining({ id: '65b000000000000000000003' }),
          details: {
            clientId: CLIENT_ID,
            prNumber: '340',
            callbackUri: CALLBACK,
            operation: method === 'PUT' ? 'put' : 'delete',
            changed: true,
          },
          context: expect.objectContaining({ requestId: 'callback-test-request', source: 'api_key' }),
        })
      );
      expect(JSON.stringify([body, h.append.mock.calls])).not.toContain(SECRET);
      expect(res.getHeader('Cache-Control')).toBe('no-store');
    }
  );

  it.each(['HEAD', 'OPTIONS', 'POST', 'PATCH', 'TRACE'])('refuses %s before auth with exact Allow', async method => {
    const { res } = await run(method, { token: null });
    expect(res.statusCode).toBe(405);
    expect(res.getHeader('Allow')).toBe('GET, PUT, DELETE');
    expect(res.getHeader('Cache-Control')).toBe('no-store');
    expect(h.findKey).not.toHaveBeenCalled();
    expect(h.presence).not.toHaveBeenCalled();
    expect(h.mutation).not.toHaveBeenCalled();
  });

  it.each([
    { query: { prNumber: ['340'] } },
    { query: { prNumber: '0' } },
    { query: { prNumber: '0340' } },
    { query: { prNumber: '１' } },
    { query: { prNumber: '1234567890123' } },
    { query: { clientId: SECRET } },
    { query: { callbackUri: SECRET } },
    { query: { [SECRET]: SECRET } },
    { url: '/api/v1/preview-oauth/callbacks/340?prNumber=340' },
    { body: { clientId: SECRET } },
    { body: { [SECRET]: SECRET } },
    { body: [SECRET] },
    { body: SECRET },
  ])('rejects malformed address or payload before client access %j', async options => {
    const { res, body } = await run('PUT', options);
    expect(res.statusCode).toBe(400);
    expect(res.getHeader('Cache-Control')).toBe('no-store');
    expect(h.presence).not.toHaveBeenCalled();
    expect(h.mutation).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it.each([
    { scopes: [] },
    { scopes: undefined },
    { scopes: [ApiKeyScope.ADMIN] },
    { scopes: [ApiKeyScope.OAUTH_CALLBACKS_WRITE, ApiKeyScope.ADMIN] },
    { oauthCallbackClientId: undefined },
    { oauthCallbackClientId: '' },
    { oauthCallbackClientId: 'b4m_other_1234abcd' },
    { organizationId: 'other' },
    { billingOwnerType: undefined },
    { billingOwnerType: CreditHolderType.Organization },
    { productId: 'other' },
    { agentId: 'other' },
    { preauthorizedLakeIds: [] },
    { metadata: { createdFrom: 'oauth-exchange' } },
    { expiresAt: undefined },
    { expiresAt: new Date(NaN) },
  ])('denies direct malformed stored key records %j', async key => {
    Object.assign(h.key, key);
    const { res } = await run('PUT');
    expect([401, 403]).toContain(res.statusCode);
    expect(h.presence).not.toHaveBeenCalled();
    expect(h.mutation).not.toHaveBeenCalled();
  });

  it.each([{ status: ApiKeyStatus.DISABLED }, { expiresAt: new Date(0) }, { keyDigest: 'rotated' }])(
    'keeps actual revocation/expiry/secret validation %j',
    async key => {
      Object.assign(h.key, key);
      expect((await run()).res.statusCode).toBe(401);
      expect(h.presence).not.toHaveBeenCalled();
    }
  );

  it('rechecks owner demotion and account state on successive requests', async () => {
    expect((await run()).res.statusCode).toBe(200);
    h.presence.mockClear();
    h.owner.isAdmin = false;
    expect((await run()).res.statusCode).toBe(403);
    expect(h.presence).not.toHaveBeenCalled();
    h.owner.isAdmin = true;
    h.owner.isBanned = true;
    expect((await run()).res.statusCode).toBe(403);
    expect(h.presence).not.toHaveBeenCalled();
  });

  it('denies absent config, missing credentials, session-only users, and wrong owners', async () => {
    h.policy = null;
    expect((await run()).res.statusCode).toBe(403);
    expect((await run('GET', { token: null })).res.statusCode).toBe(401);
    expect((await run('GET', { token: null, user: { ...h.owner, isAdmin: true } })).res.statusCode).toBe(403);
    h.owner.id = '65b000000000000000000002';
    expect((await run()).res.statusCode).toBe(403);
    expect(h.presence).not.toHaveBeenCalled();
  });

  it('enforces the real per-key limiter before client access', async () => {
    h.counter.mockResolvedValue({ success: false, count: 60, expiresAt: new Date(Date.now() + 60_000) });
    expect((await run()).res.statusCode).toBe(429);
    expect(h.presence).not.toHaveBeenCalled();
    expect(h.mutation).not.toHaveBeenCalled();
  });

  it.each([
    [new NotFoundError(SECRET), 404],
    [new ConflictError(SECRET), 409],
    [new Error(SECRET), 500],
  ])('maps operational failures to finite redacted errors', async (error, status) => {
    h.presence.mockRejectedValue(error);
    const { res, body } = await run();
    expect(res.statusCode).toBe(status);
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(res.getHeader('Cache-Control')).toBe('no-store');
  });

  it.each(['PUT', 'DELETE'])('%s audits no-op confirmations', async method => {
    h.mutation.mockImplementation(async (input, audit) => {
      const result = {
        clientDbId: '65b000000000000000000003',
        clientId: CLIENT_ID,
        present: input.operation === 'put',
        changed: false,
      };
      const receipt = await audit(result);
      return { ...result, auditId: receipt.id };
    });
    const { res, body } = await run(method);
    expect(res.statusCode).toBe(200);
    expect(body).toMatchObject({ changed: false, auditId: 'audit-1' });
    expect(h.append).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ changed: false }) })
    );
  });

  it('waits for the service commit before sending a receipt', async () => {
    let complete!: (value: unknown) => void;
    h.mutation.mockImplementation(
      () =>
        new Promise(resolve => {
          complete = resolve;
        })
    );
    const { req, res } = createMocks(
      {
        method: 'PUT',
        url: '/api/v1/preview-oauth/callbacks/340',
        query: { prNumber: '340' },
        headers: { 'x-api-key': TOKEN },
      },
      { eventEmitter: EventEmitter }
    );
    const response = handler(req as unknown as Request, res as unknown as Response);
    await vi.waitFor(() => expect(h.mutation).toHaveBeenCalled());
    expect(res._isEndCalled()).toBe(false);
    complete({ clientId: CLIENT_ID, present: true, changed: true, auditId: 'audit-committed' });
    await response;
    expect(res._getJSONData()).toMatchObject({ auditId: 'audit-committed' });
  });

  it('rejects a null strict audit receipt', async () => {
    h.append.mockResolvedValue(null);
    const { res, body } = await run('PUT');
    expect(res.statusCode).toBe(500);
    expect(body).not.toHaveProperty('auditId');
  });

  it('returns no receipt on strict audit failure or unknown commit outcome', async () => {
    h.append.mockRejectedValue(new Error(SECRET));
    const first = await run('PUT');
    expect(first.res.statusCode).toBe(500);
    expect(first.body).not.toHaveProperty('auditId');
    h.mutation.mockRejectedValue(new Error(SECRET));
    const second = await run('DELETE');
    expect(second.res.statusCode).toBe(500);
    expect(JSON.stringify([first.body, second.body])).not.toContain(SECRET);
  });
});
