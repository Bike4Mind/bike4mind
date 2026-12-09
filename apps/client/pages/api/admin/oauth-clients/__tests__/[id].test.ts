import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope, BadRequestError, NotFoundError } from '@bike4mind/common';

const { handlers, configs, db, keys, recordAdminActionFromRequest, endKeyRealtimeConnections } = vi.hoisted(() => ({
  endKeyRealtimeConnections: vi.fn().mockResolvedValue(undefined),
  keys: { revokeLiveExchangeKeysByOAuthClientId: vi.fn() },
  configs: {} as Record<string, unknown>,
  handlers: {} as Record<string, Record<string, (req: unknown, res: unknown) => unknown>>,
  db: { getOAuthClient: vi.fn(), updateOAuthClient: vi.fn(), rotateOAuthClientSecret: vi.fn() },
  recordAdminActionFromRequest: vi.fn().mockResolvedValue(null),
}));

// Each route module calls baseApi() once; record its handlers under the module being imported.
let current = '';
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (config?: unknown) => {
    configs[current] = config;
    const bucket: Record<string, (req: unknown, res: unknown) => unknown> = {};
    handlers[current] = bucket;
    const middlewares: Array<(req: unknown, res: unknown, next: () => void) => void> = [];
    const chain: Record<string, unknown> = {
      use: (middleware: (req: unknown, res: unknown, next: () => void) => void) => {
        middlewares.push(middleware);
        return chain;
      },
    };
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      chain[method] = (fn: (req: unknown, res: unknown) => unknown) => {
        bucket[method] = async (req: unknown, res: unknown) => {
          for (const middleware of middlewares) middleware(req, res, () => undefined);
          return fn(req, res);
        };
        return chain;
      };
    }
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => db);
vi.mock('@server/utils/adminApiKeyActions', () => ({ endKeyRealtimeConnections }));
vi.mock('@bike4mind/database/auth', () => ({ userApiKeyRepository: keys }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest }));

const view = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  clientId: 'b4m_my_app_0011aabb',
  name: 'My App',
  clientType: 'relying-party',
  tokenEndpointAuthMethod: 'client_secret_post',
  redirectUris: ['https://app.example.test/cb'],
  postLogoutRedirectUris: [],
  allowedScopes: ['openid'],
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});
const SECRET = 'rotated-plaintext-secret';

function makeReqRes(method: string, over: { user?: unknown; body?: unknown; query?: unknown } = {}) {
  const { req, res } = createMocks({ method });
  (req as { user?: unknown }).user = 'user' in over ? over.user : { isAdmin: true, id: 'admin-1', username: 'root' };
  (req as { body?: unknown }).body = over.body ?? {};
  (req as { query?: unknown }).query = over.query ?? { id: 'c1' };
  return { req, res };
}

beforeEach(async () => {
  vi.clearAllMocks();
  db.getOAuthClient.mockResolvedValue(view());
  if (!handlers.update) {
    current = 'update';
    await import('@pages/api/admin/oauth-clients/[id]/index');
    current = 'rotate';
    await import('@pages/api/admin/oauth-clients/[id]/rotate-secret');
  }
});

describe('route registration', () => {
  it.each(['update', 'rotate'])('%s requires the admin API-key scope', route => {
    expect(configs[route]).toEqual(expect.objectContaining({ requiredScopes: [ApiKeyScope.ADMIN] }));
  });
});

describe('PATCH /api/admin/oauth-clients/[id]', () => {
  it("deactivating revokes the client's live exchange keys and audits the count", async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view({ isActive: false }) });
    keys.revokeLiveExchangeKeysByOAuthClientId.mockResolvedValue({ revokedCount: 3, keyIds: ['k1', 'k2', 'k3'] });
    const { req, res } = makeReqRes('PATCH', { body: { isActive: false } });
    await handlers.update.patch(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(keys.revokeLiveExchangeKeysByOAuthClientId).toHaveBeenCalledWith('b4m_my_app_0011aabb', {
      revokedBy: 'admin-1',
      revokedReason: 'OAuth client deactivated',
    });
    expect(db.updateOAuthClient.mock.invocationCallOrder[0]).toBeLessThan(
      keys.revokeLiveExchangeKeysByOAuthClientId.mock.invocationCallOrder[0]
    );
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'oauth_client.deactivated',
        details: { clientId: 'b4m_my_app_0011aabb', revokedExchangeKeys: 3 },
      })
    );
    expect(endKeyRealtimeConnections.mock.calls.map(call => call[0]).sort()).toEqual(['k1', 'k2', 'k3']);
  });

  it('attributes the sweep to the impersonator when the admin is impersonated', async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view({ isActive: false }) });
    keys.revokeLiveExchangeKeysByOAuthClientId.mockResolvedValue({ revokedCount: 0, keyIds: [] });
    const { req, res } = makeReqRes('PATCH', {
      body: { isActive: false },
      user: { isAdmin: true, id: 'admin-1', impersonatedBy: 'root-9' },
    });
    await handlers.update.patch(req, res);
    expect(keys.revokeLiveExchangeKeysByOAuthClientId).toHaveBeenCalledWith('b4m_my_app_0011aabb', {
      revokedBy: 'root-9',
      revokedReason: 'OAuth client deactivated',
    });
  });

  it('re-sweeps when an already inactive client is deactivated again', async () => {
    const inactive = view({ isActive: false });
    db.updateOAuthClient.mockResolvedValue({ before: inactive, after: inactive });
    keys.revokeLiveExchangeKeysByOAuthClientId.mockResolvedValue({ revokedCount: 0, keyIds: [] });
    const { req, res } = makeReqRes('PATCH', { body: { isActive: false } });
    await handlers.update.patch(req, res);
    expect(keys.revokeLiveExchangeKeysByOAuthClientId).toHaveBeenCalledTimes(1);
  });

  it('still audits the deactivation when the key sweep fails, then surfaces the failure', async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view({ isActive: false }) });
    keys.revokeLiveExchangeKeysByOAuthClientId.mockRejectedValueOnce(new Error('db down'));
    const { req, res } = makeReqRes('PATCH', { body: { isActive: false } });
    await expect(handlers.update.patch(req, res)).rejects.toThrow('db down');
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'oauth_client.deactivated',
        details: { clientId: 'b4m_my_app_0011aabb' },
      })
    );
  });

  it('leaves exchange keys alone on any other update', async () => {
    db.updateOAuthClient.mockResolvedValue({
      before: view(),
      after: view({ redirectUris: ['https://app.example.test/cb2'] }),
    });
    const { req, res } = makeReqRes('PATCH', { body: { redirectUris: ['https://app.example.test/cb2'] } });
    await handlers.update.patch(req, res);
    expect(keys.revokeLiveExchangeKeysByOAuthClientId).not.toHaveBeenCalled();
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ details: { clientId: 'b4m_my_app_0011aabb' } })
    );
  });

  it('audits postLogoutRedirectUris before/after', async () => {
    const uris = ['https://app.example.test/signed-out'];
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view({ postLogoutRedirectUris: uris }) });
    const { req, res } = makeReqRes('PATCH', { body: { postLogoutRedirectUris: uris } });
    await handlers.update.patch(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        changes: expect.arrayContaining([{ field: 'postLogoutRedirectUris', before: [], after: uris }]),
      })
    );
  });

  it('rejects a non-admin with 403', async () => {
    const { req, res } = makeReqRes('PATCH', { user: { isAdmin: false, id: 'u1' }, body: { isActive: false } });
    await expect(handlers.update.patch(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.updateOAuthClient).not.toHaveBeenCalled();
  });

  it('rejects a delegated settings:manage admin: only a full admin changes an OAuth client', async () => {
    const { req, res } = makeReqRes('PATCH', {
      user: { isAdmin: false, id: 'd1', adminPermissions: ['settings:manage'] },
      body: { redirectUris: ['https://app.example.test/cb2'] },
    });
    await expect(handlers.update.patch(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.updateOAuthClient).not.toHaveBeenCalled();
  });

  it('updates redirect URIs and audits the before/after diff', async () => {
    const uris = ['https://app.example.test/cb2'];
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view({ redirectUris: uris }) });
    const { req, res } = makeReqRes('PATCH', { body: { redirectUris: uris } });
    await handlers.update.patch(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().redirectUris).toEqual(uris);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'oauth_client.updated',
        target: expect.objectContaining({ kind: 'oauthClient', id: 'c1' }),
        changes: [
          { field: 'redirectUris', before: ['https://app.example.test/cb'], after: uris },
          { field: 'postLogoutRedirectUris', before: [], after: [] },
          { field: 'isActive', before: true, after: true },
          { field: 'allowedScopes', before: ['openid'], after: ['openid'] },
          { field: 'federatedIdp', before: null, after: null },
          { field: 'rateLimit', before: null, after: null },
          { field: 'unpaidAccountLimits', before: null, after: null },
          { field: 'unpaidAccountsAllowed', before: null, after: null },
        ],
      })
    );
  });

  it('audits allowedScopes and federatedIdp before/after', async () => {
    const idp = {
      issuer: 'https://b4m.example.test',
      audience: 'b4m_my_app_0011aabb',
      jwksUri: 'https://b4m.example.test/api/oauth/jwks',
      subjectSource: 'sub' as const,
    };
    db.updateOAuthClient.mockResolvedValue({
      before: view(),
      after: view({ allowedScopes: ['openid', 'ai:generate'], federatedIdp: idp }),
    });
    const { req, res } = makeReqRes('PATCH', {
      body: {
        allowedScopes: ['openid', 'ai:generate'],
        federatedIdp: { subjectSource: 'sub', issuer: idp.issuer, jwksUri: idp.jwksUri },
      },
    });
    await handlers.update.patch(req, res);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'oauth_client.updated',
        changes: expect.arrayContaining([
          { field: 'allowedScopes', before: ['openid'], after: ['openid', 'ai:generate'] },
          { field: 'federatedIdp', before: null, after: idp },
        ]),
      })
    );
  });

  it.each([null, { requestsPerMinute: 300, requestsPerDay: 20_000 }])(
    'audits a profile update to %j',
    async rateLimit => {
      const previous = { requestsPerMinute: 60, requestsPerDay: 1000 };
      db.updateOAuthClient.mockResolvedValue({ before: view({ rateLimit: previous }), after: view({ rateLimit }) });
      const { req, res } = makeReqRes('PATCH', { body: { rateLimit } });
      await handlers.update.patch(req, res);
      expect(db.updateOAuthClient).toHaveBeenCalledWith('c1', { rateLimit });
      expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
        req,
        expect.objectContaining({
          changes: expect.arrayContaining([{ field: 'rateLimit', before: previous, after: rateLimit }]),
        })
      );
    }
  );

  it('audits an unpaidAccountLimits update before/after', async () => {
    const unpaidAccountLimits = { requestsPerMinute: 5, requestsPerDay: 50, tokensPerMinute: 10_000, maxConcurrent: 1 };
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view({ unpaidAccountLimits }) });
    const { req, res } = makeReqRes('PATCH', { body: { unpaidAccountLimits } });
    await handlers.update.patch(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(db.updateOAuthClient).toHaveBeenCalledWith('c1', { unpaidAccountLimits });
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        changes: expect.arrayContaining([{ field: 'unpaidAccountLimits', before: null, after: unpaidAccountLimits }]),
      })
    );
  });

  it('audits an unpaidAccountsAllowed opt-out', async () => {
    db.updateOAuthClient.mockResolvedValue({
      before: view(),
      after: view({ unpaidAccountsAllowed: false }),
    });
    const { req, res } = makeReqRes('PATCH', { body: { unpaidAccountsAllowed: false } });
    await handlers.update.patch(req, res);
    expect(db.updateOAuthClient).toHaveBeenCalledWith('c1', { unpaidAccountsAllowed: false });
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        changes: expect.arrayContaining([{ field: 'unpaidAccountsAllowed', before: null, after: false }]),
      })
    );
  });

  it('passes federatedIdp null through to remove the trust config', async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view() });
    const { req, res } = makeReqRes('PATCH', { body: { federatedIdp: null } });
    await handlers.update.patch(req, res);
    expect(db.updateOAuthClient).toHaveBeenCalledWith('c1', { federatedIdp: null });
  });

  it('audits a deactivation as its own event', async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view({ isActive: false }) });
    const { req, res } = makeReqRes('PATCH', { body: { isActive: false } });
    await handlers.update.patch(req, res);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ action: 'oauth_client.deactivated' })
    );
  });

  it('audits re-activating an inactive client as its own event', async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view({ isActive: false }), after: view() });
    const { req, res } = makeReqRes('PATCH', { body: { isActive: true } });
    await handlers.update.patch(req, res);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ action: 'oauth_client.activated' })
    );
  });

  it('audits an unchanged isActive as a plain update', async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view() });
    const { req, res } = makeReqRes('PATCH', { body: { isActive: true } });
    await handlers.update.patch(req, res);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ action: 'oauth_client.updated' })
    );
  });

  it.each([{}, { id: ['a', 'b'] }])('rejects a missing or non-string id %j with 400', async query => {
    const { req, res } = makeReqRes('PATCH', { body: { isActive: false }, query });
    await expect(handlers.update.patch(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(db.updateOAuthClient).not.toHaveBeenCalled();
  });

  it('returns 404 and writes no audit event when the client does not exist', async () => {
    db.updateOAuthClient.mockRejectedValue(new NotFoundError('OAuth client not found'));
    const { req, res } = makeReqRes('PATCH', { body: { isActive: false } });
    await expect(handlers.update.patch(req, res)).rejects.toMatchObject({ statusCode: 404 });
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('rejects a body that tries to change anything but redirect URIs and active state', async () => {
    const { req, res } = makeReqRes('PATCH', { body: { clientType: 'first-party' } });
    await expect(handlers.update.patch(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(db.updateOAuthClient).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/oauth-clients/[id]/rotate-secret', () => {
  it('rejects a non-admin with 403', async () => {
    const { req, res } = makeReqRes('POST', { user: { isAdmin: false, id: 'u1' } });
    await expect(handlers.rotate.post(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.rotateOAuthClientSecret).not.toHaveBeenCalled();
  });

  it('rejects a delegated settings:manage admin before any secret is issued', async () => {
    const { req, res } = makeReqRes('POST', {
      user: { isAdmin: false, id: 'd1', adminPermissions: ['settings:manage'] },
    });
    await expect(handlers.rotate.post(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(db.rotateOAuthClientSecret).not.toHaveBeenCalled();
  });

  it('returns the new secret once and audits without it', async () => {
    db.rotateOAuthClientSecret.mockResolvedValue({ client: view(), clientSecret: SECRET });
    const { req, res } = makeReqRes('POST');
    await handlers.rotate.post(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().clientSecret).toBe(SECRET);
    expect(res.getHeader('Cache-Control')).toBe('no-store');
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ action: 'oauth_client.secret_rotated' })
    );
    expect(JSON.stringify(recordAdminActionFromRequest.mock.calls.map(([, input]) => input))).not.toContain(SECRET);
  });

  it.each([{}, { id: ['a', 'b'] }])('rejects a missing or non-string id %j with 400', async query => {
    const { req, res } = makeReqRes('POST', { query });
    await expect(handlers.rotate.post(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(db.rotateOAuthClientSecret).not.toHaveBeenCalled();
  });

  it('returns 404 and writes no audit event when the client does not exist', async () => {
    db.rotateOAuthClientSecret.mockRejectedValue(new NotFoundError('OAuth client not found'));
    const { req, res } = makeReqRes('POST');
    await expect(handlers.rotate.post(req, res)).rejects.toMatchObject({ statusCode: 404 });
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });

  it('returns 400 and writes no audit event when the client is public', async () => {
    db.rotateOAuthClientSecret.mockRejectedValue(new BadRequestError('public client'));
    const { req, res } = makeReqRes('POST');
    await expect(handlers.rotate.post(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
  });
});

describe('identity:manage delegate on /api/admin/oauth-clients/[id]', () => {
  const delegate = { isAdmin: false, id: 'delegate-1', adminPermissions: ['identity:manage'] };
  const idp = { subjectSource: 'sub', issuer: 'https://b4m.example.test', jwksUri: 'https://b4m.example.test/jwks' };

  it("edits the client's own settings", async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view({ allowedScopes: ['openid', 'email'] }) });
    const { req, res } = makeReqRes('PATCH', { user: delegate, body: { allowedScopes: ['openid', 'email'] } });
    await handlers.update.patch(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(db.updateOAuthClient).toHaveBeenCalledOnce();
  });

  it.each([
    ['sets', idp],
    ['removes', null],
  ])('refuses an edit that %s the federated identity provider and never writes', async (_verb, federatedIdp) => {
    const { req, res } = makeReqRes('PATCH', { user: delegate, body: { allowedScopes: ['openid'], federatedIdp } });
    await expect(handlers.update.patch(req, res)).rejects.toThrow(
      "Only full administrators can change an OAuth client's federated identity provider"
    );
    expect(db.updateOAuthClient).not.toHaveBeenCalled();
  });

  it('lets a full admin set the federated identity provider', async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view() });
    const { req, res } = makeReqRes('PATCH', { body: { federatedIdp: idp } });
    await handlers.update.patch(req, res);
    expect(db.updateOAuthClient).toHaveBeenCalledOnce();
  });

  it('rotates the secret', async () => {
    db.rotateOAuthClientSecret.mockResolvedValue({ client: view(), clientSecret: SECRET });
    const { req, res } = makeReqRes('POST', { user: delegate });
    await handlers.rotate.post(req, res);
    expect(db.rotateOAuthClientSecret).toHaveBeenCalledOnce();
  });

  it('refuses any edit to a first-party client and never writes', async () => {
    db.getOAuthClient.mockResolvedValue(view({ clientType: 'first-party' }));
    const { req, res } = makeReqRes('PATCH', {
      user: delegate,
      body: { redirectUris: ['https://elsewhere.example.test/cb'] },
    });
    await expect(handlers.update.patch(req, res)).rejects.toThrow(
      'Only full administrators can change a first-party OAuth client'
    );
    expect(db.updateOAuthClient).not.toHaveBeenCalled();
  });

  it("refuses to rotate a first-party client's secret before any secret is issued", async () => {
    db.getOAuthClient.mockResolvedValue(view({ clientType: 'first-party' }));
    const { req, res } = makeReqRes('POST', { user: delegate });
    await expect(handlers.rotate.post(req, res)).rejects.toThrow(
      'Only full administrators can rotate the secret of a first-party OAuth client'
    );
    expect(db.rotateOAuthClientSecret).not.toHaveBeenCalled();
  });

  it('lets a full admin edit and rotate a first-party client without the extra lookup', async () => {
    db.updateOAuthClient.mockResolvedValue({ before: view(), after: view() });
    db.rotateOAuthClientSecret.mockResolvedValue({ client: view(), clientSecret: SECRET });
    const patch = makeReqRes('PATCH', { body: { redirectUris: ['https://app.example.test/cb'] } });
    await handlers.update.patch(patch.req, patch.res);
    const rotate = makeReqRes('POST');
    await handlers.rotate.post(rotate.req, rotate.res);
    expect(db.updateOAuthClient).toHaveBeenCalledOnce();
    expect(db.rotateOAuthClientSecret).toHaveBeenCalledOnce();
    expect(db.getOAuthClient).not.toHaveBeenCalled();
  });
});
