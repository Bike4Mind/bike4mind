import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * POST /api/user-api-keys/[id]/rotate and .../revoke: the routes are thin - they
 * forward to the service with the userApiKeys + organizations adapters. These
 * assert the org adapter is threaded (so the service's org-admin resolution has
 * its dependency) and that a service NotFoundError propagates. The service's own
 * minter-vs-org-admin authorization is covered in its unit tests.
 */

const mockRefs = vi.hoisted(() => ({
  rotateHandler: null as null | ((req: any, res: any) => unknown),
  revokeHandler: null as null | ((req: any, res: any) => unknown),
}));

// A fresh chain per import so rotate and revoke capture their own handler.
const mintedKeyShapeMock = vi.hoisted(() => vi.fn());
const isApiKeyAccessAllowedMock = vi.hoisted(() =>
  vi.fn(async (_user: unknown, _billing?: unknown, _request?: unknown) => true)
);
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', async () => {
  const { ForbiddenError } = await import('@bike4mind/server-utils/utils/errors');
  const message = 'API keys require an active paid subscription';
  return {
    API_KEY_ACCESS_DENIED_MESSAGE: message,
    isApiKeyAccessAllowed: isApiKeyAccessAllowedMock,
    assertApiKeyMintAllowed: async (user: unknown, billing: unknown, key: unknown, request?: unknown) => {
      mintedKeyShapeMock(key);
      if (!(await isApiKeyAccessAllowedMock(user, billing, request))) throw new ForbiddenError(message);
    },
  };
});
vi.mock('@server/middlewares/baseApi', () => {
  const makeChain = (slot: 'rotateHandler' | 'revokeHandler') => {
    const chain: any = {
      get: () => chain,
      patch: () => chain,
      post: (fn: any) => {
        mockRefs[slot] = fn;
        return chain;
      },
    };
    return chain;
  };
  let calls = 0;
  return { baseApi: () => makeChain(calls++ === 0 ? 'rotateHandler' : 'revokeHandler') };
});

const rotateUserApiKey = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ id: 'key-1', name: 'k', keyPrefix: 'b4m_live_x', key: 'b4m_live_secret' })
);
const selfRevoke = { id: 'key-1', name: 'k', keyPrefix: 'b4m_live_x', holderUserId: 'admin-user', didRevoke: true };
const revokeUserApiKey = vi.hoisted(() => vi.fn());
const resolveOwnedApiKey = vi.hoisted(() => vi.fn().mockResolvedValue({ id: 'key-1' }));
vi.mock('@bike4mind/services/userApiKeyService', () => ({ rotateUserApiKey, revokeUserApiKey, resolveOwnedApiKey }));

const requireStepUp = vi.hoisted(() => vi.fn(async (_req?: unknown) => undefined));
vi.mock('@server/auth/stepUp', () => ({ requireStepUp }));
const scopeAccess = vi.hoisted(() => ({
  current: {
    hasOptiAccess: false,
    hasOverwatchAccess: false,
    hearthEnabled: false,
    bypass: true,
    entitlements: new Set(),
  },
}));
vi.mock('@server/entitlements/apiKeyScopeAccess', () => ({
  resolveApiKeyScopeAccess: vi.fn(async () => scopeAccess.current),
}));

const notifyApiKeyRotationReown = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const notifyApiKeyOrgRevoke = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@server/utils/apiKeyRotationNotifier', () => ({ notifyApiKeyRotationReown, notifyApiKeyOrgRevoke }));
const recordAdminActionFromRequest = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest }));
const inTransaction = vi.hoisted(() => ({ active: false }));

const userApiKeyRepository = vi.hoisted(() => ({}));
vi.mock('@bike4mind/database/auth', () => ({ userApiKeyRepository }));
const organizationRepository = vi.hoisted(() => ({
  findIdsAdministeredBy: vi.fn(),
  findById: vi.fn().mockResolvedValue({ id: 'org-1', name: 'Acme' }),
}));
vi.mock('@bike4mind/database', () => ({
  organizationRepository,
  withTransaction: async (fn: () => Promise<unknown>) => {
    inTransaction.active = true;
    try {
      return await fn();
    } finally {
      inTransaction.active = false;
    }
  },
  realtimeConnectionRepository: { endConnections: vi.fn().mockResolvedValue({ connectionIds: [] }) },
}));
const endKeyRealtimeConnections = vi.hoisted(() =>
  vi.fn(async (_keyId: string, _logger: unknown) => {
    // Its writes never join the transaction, so it must run only after the revoke commits.
    expect(inTransaction.active).toBe(false);
  })
);
vi.mock('@server/utils/adminApiKeyActions', () => ({ endKeyRealtimeConnections }));
const logEventSafe = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEventSafe }));

import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { realtimeConnectionRepository } from '@bike4mind/database';
// Order matters: the first baseApi() call is rotate, the second is revoke.
import '@pages/api/user-api-keys/[id]/rotate';
import '@pages/api/user-api-keys/[id]/revoke';

function post(id: string | undefined, body: unknown = {}) {
  const { req, res } = createMocks({ method: 'POST', query: id === undefined ? {} : { id }, body });
  (req as any).user = { id: 'admin-user', isAdmin: false };
  (req as any).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
}

describe('POST /api/user-api-keys/[id]/rotate', () => {
  beforeEach(() => vi.clearAllMocks());

  describe('a key holding personas:mint', () => {
    beforeEach(() => {
      scopeAccess.current = { ...scopeAccess.current, bypass: true };
      resolveOwnedApiKey.mockResolvedValue({ id: 'key-1', scopes: ['personas:mint'] });
    });

    it('requires step-up, then rotates', async () => {
      const { req, res } = post('key-1');
      await mockRefs.rotateHandler!(req, res);
      expect(requireStepUp).toHaveBeenCalledWith(req);
      expect(rotateUserApiKey).toHaveBeenCalled();
      expect(res._getStatusCode()).toBe(200);
    });

    it('answers 403 when the owner is no longer offered the scope, without step-up or rotation', async () => {
      scopeAccess.current = { ...scopeAccess.current, bypass: false };
      const { req, res } = post('key-1');
      await expect(mockRefs.rotateHandler!(req, res)).rejects.toMatchObject({ statusCode: 403 });
      expect(requireStepUp).not.toHaveBeenCalled();
      expect(rotateUserApiKey).not.toHaveBeenCalled();
    });

    it('does not rotate when step-up is refused', async () => {
      requireStepUp.mockRejectedValueOnce(new Error('step-up required'));
      const { req, res } = post('key-1');
      await expect(mockRefs.rotateHandler!(req, res)).rejects.toThrow('step-up required');
      expect(rotateUserApiKey).not.toHaveBeenCalled();
    });
  });

  it('skips the persona checks for a key without personas:mint', async () => {
    resolveOwnedApiKey.mockResolvedValue({ id: 'key-1', scopes: ['me:read'] });
    scopeAccess.current = { ...scopeAccess.current, bypass: false };
    const { req, res } = post('key-1');
    await mockRefs.rotateHandler!(req, res);
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(res._getStatusCode()).toBe(200);
  });

  it("judges the rotation by the key's own scopes, MCP flag and ceiling", async () => {
    resolveOwnedApiKey.mockResolvedValue({
      id: 'key-1',
      scopes: ['me:read', 'ai:chat'],
      explicitScopeOnly: true,
      exposureCeiling: 'public',
    });
    const { req, res } = post('key-1');
    await mockRefs.rotateHandler!(req, res);
    expect(mintedKeyShapeMock).toHaveBeenCalledWith({
      scopes: ['me:read', 'ai:chat'],
      explicitScopeOnly: true,
      exposureCeiling: 'public',
    });
  });

  it('threads the organizations adapter into rotateUserApiKey and returns 200', async () => {
    const { req, res } = post('key-1');
    await mockRefs.rotateHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(rotateUserApiKey).toHaveBeenCalledWith(
      'admin-user',
      { keyId: 'key-1' },
      expect.objectContaining({
        db: expect.objectContaining({ organizations: organizationRepository }),
      })
    );
  });

  it('wires the realtime connection repository so a rotation ends the key sockets', async () => {
    const { req, res } = post('key-1');
    await mockRefs.rotateHandler!(req, res);
    expect(rotateUserApiKey).toHaveBeenCalledWith('admin-user', { keyId: 'key-1' }, expect.anything());
    const [, , adapters] = rotateUserApiKey.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { db: { realtimeConnections: unknown } },
    ];
    expect(adapters.db.realtimeConnections).toBe(realtimeConnectionRepository);
  });

  it('propagates a service NotFoundError', async () => {
    rotateUserApiKey.mockRejectedValueOnce(new NotFoundError('API key not found'));
    const { req, res } = post('key-1');
    await expect(mockRefs.rotateHandler!(req, res)).rejects.toThrow(/not found/i);
  });

  it('passes undefined callerScopes for a browser/JWT caller (no apiKeyInfo)', async () => {
    const { req, res } = post('key-1');
    await mockRefs.rotateHandler!(req, res);
    expect(rotateUserApiKey).toHaveBeenCalledWith(
      'admin-user',
      { keyId: 'key-1' },
      expect.objectContaining({ callerScopes: undefined })
    );
  });

  it('threads an API keys held scopes through as callerScopes', async () => {
    const { req, res } = post('key-1');
    (req as any).apiKeyInfo = { scopes: ['notebooks:read'] };
    await mockRefs.rotateHandler!(req, res);
    expect(rotateUserApiKey).toHaveBeenCalledWith(
      'admin-user',
      { keyId: 'key-1' },
      expect.objectContaining({ callerScopes: ['notebooks:read'] })
    );
  });

  it("threads the calling key's expiresAt through as callerExpiresAt", async () => {
    const expiresAt = new Date('2027-01-01T00:00:00Z');
    const { req, res } = post('key-1');
    Object.assign(req, { apiKeyInfo: { scopes: ['api-keys:manage'], expiresAt } });
    await mockRefs.rotateHandler!(req, res);
    expect(rotateUserApiKey).toHaveBeenCalledWith(
      'admin-user',
      { keyId: 'key-1' },
      expect.objectContaining({ callerExpiresAt: expiresAt })
    );
  });

  it('maps an API key with absent scopes to [] (denies), not undefined (skip)', async () => {
    // Fail-open fix: apiKeyInfo present but scopes absent must not read as a browser
    // caller. [] means "holds no scope", so the service denies the escalation.
    const { req, res } = post('key-1');
    (req as any).apiKeyInfo = {}; // scopes undefined
    await mockRefs.rotateHandler!(req, res);
    expect(rotateUserApiKey).toHaveBeenCalledWith(
      'admin-user',
      { keyId: 'key-1' },
      expect.objectContaining({ callerScopes: [] })
    );
  });

  it('calls the re-own notifier with previousOwnerUserId and key name when set', async () => {
    rotateUserApiKey.mockResolvedValueOnce({
      id: 'key-1',
      name: 'k',
      keyPrefix: 'b4m_live_x',
      key: 'b4m_live_secret',
      previousOwnerUserId: 'minter',
    });
    const { req, res } = post('key-1');
    await mockRefs.rotateHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(notifyApiKeyRotationReown).toHaveBeenCalledWith('minter', 'k', req.logger);
  });

  it('skips the re-own notifier when previousOwnerUserId is absent', async () => {
    const { req, res } = post('key-1');
    await mockRefs.rotateHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(notifyApiKeyRotationReown).not.toHaveBeenCalled();
  });

  it('returns 200 with the credential when the notifier does not settle within 5s', async () => {
    rotateUserApiKey.mockResolvedValueOnce({
      id: 'key-1',
      name: 'k',
      keyPrefix: 'b4m_live_x',
      key: 'b4m_live_secret',
      previousOwnerUserId: 'minter',
    });
    // Never-settling notifier simulates a stalled SMTP host.
    notifyApiKeyRotationReown.mockReturnValueOnce(new Promise(() => {}));
    vi.useFakeTimers();
    const { req, res } = post('key-1');
    const handlerP = mockRefs.rotateHandler!(req, res) as Promise<unknown>;
    await vi.advanceTimersByTimeAsync(5_000);
    await handlerP;
    vi.useRealTimers();
    expect(res._getStatusCode()).toBe(200);
    expect(JSON.parse(res._getData()).key).toBe('b4m_live_secret');
  });
});

describe('POST /api/user-api-keys/[id]/revoke', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    revokeUserApiKey.mockResolvedValue(selfRevoke);
  });

  it('records no org audit row and sends no notice when the minter revokes their own key', async () => {
    revokeUserApiKey.mockResolvedValueOnce({ ...selfRevoke, organizationId: 'org-1' });
    const { req, res } = post('key-1');
    await mockRefs.revokeHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
    expect(notifyApiKeyOrgRevoke).not.toHaveBeenCalled();
  });

  it("audits an org admin's revoke of a member key inside the revoke transaction, then notifies the holder", async () => {
    revokeUserApiKey.mockResolvedValueOnce({ ...selfRevoke, holderUserId: 'member-1', organizationId: 'org-1' });
    recordAdminActionFromRequest.mockImplementationOnce(async () => expect(inTransaction.active).toBe(true));
    const { req, res } = post('key-1', { reason: 'left team' });
    await mockRefs.revokeHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'org.api_key.member_revoked',
        actorScope: 'organization',
        target: { kind: 'organization', id: 'org-1', displayName: 'Acme' },
        details: { keyId: 'key-1', keyPrefix: 'b4m_live_x', creatorUserId: 'member-1', reason: 'left team' },
      })
    );
    expect(notifyApiKeyOrgRevoke).toHaveBeenCalledWith('member-1', 'k', 'Acme', req.logger);
  });

  it('fails the request, without notifying the holder or tearing down sockets, when the audit write throws', async () => {
    revokeUserApiKey.mockResolvedValueOnce({ ...selfRevoke, holderUserId: 'member-1', organizationId: 'org-1' });
    recordAdminActionFromRequest.mockRejectedValueOnce(new Error('audit store down'));
    const { req, res } = post('key-1');
    await expect(mockRefs.revokeHandler!(req, res)).rejects.toThrow('audit store down');
    expect(notifyApiKeyOrgRevoke).not.toHaveBeenCalled();
    expect(endKeyRealtimeConnections).not.toHaveBeenCalled();
    expect(logEventSafe).not.toHaveBeenCalled();
  });

  it('still audits and notifies the holder when the billing org document is gone', async () => {
    revokeUserApiKey.mockResolvedValueOnce({ ...selfRevoke, holderUserId: 'member-1', organizationId: 'org-1' });
    organizationRepository.findById.mockResolvedValueOnce(null);
    const { req, res } = post('key-1');
    await mockRefs.revokeHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ target: { kind: 'organization', id: 'org-1', displayName: 'org-1' } })
    );
    expect(notifyApiKeyOrgRevoke).toHaveBeenCalledWith('member-1', 'k', 'your organization', req.logger);
  });

  it('trims the reason before it reaches the service and the audit row', async () => {
    revokeUserApiKey.mockResolvedValueOnce({ ...selfRevoke, holderUserId: 'member-1', organizationId: 'org-1' });
    const { req, res } = post('key-1', { reason: '  left team  ' });
    await mockRefs.revokeHandler!(req, res);
    expect(revokeUserApiKey).toHaveBeenCalledWith(
      'admin-user',
      { keyId: 'key-1', reason: 'left team' },
      expect.anything()
    );
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ details: expect.objectContaining({ reason: 'left team' }) })
    );
  });

  it('revokes on a bodyless POST that arrives as an empty string', async () => {
    revokeUserApiKey.mockResolvedValueOnce(selfRevoke);
    const { req, res } = post('key-1');
    req.body = '';
    await mockRefs.revokeHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(revokeUserApiKey).toHaveBeenCalledWith(
      'admin-user',
      { keyId: 'key-1', reason: undefined },
      expect.anything()
    );
  });

  it('rejects a reason over 500 characters before revoking', async () => {
    const { req, res } = post('key-1', { reason: 'x'.repeat(501) });
    await expect(mockRefs.revokeHandler!(req, res)).rejects.toThrow();
    expect(revokeUserApiKey).not.toHaveBeenCalled();
  });

  it('records nothing, logs no event and notifies nobody when the key was already revoked', async () => {
    revokeUserApiKey.mockResolvedValueOnce({
      ...selfRevoke,
      holderUserId: 'member-1',
      organizationId: 'org-1',
      didRevoke: false,
    });
    const { req, res } = post('key-1');
    await mockRefs.revokeHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(recordAdminActionFromRequest).not.toHaveBeenCalled();
    expect(logEventSafe).not.toHaveBeenCalled();
    expect(notifyApiKeyOrgRevoke).not.toHaveBeenCalled();
  });

  it('threads the organizations adapter into revokeUserApiKey and returns 200', async () => {
    const { req, res } = post('key-1', { reason: 'rotated out' });
    await mockRefs.revokeHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(revokeUserApiKey).toHaveBeenCalledWith(
      'admin-user',
      { keyId: 'key-1', reason: 'rotated out' },
      expect.anything()
    );
    const [, , adapters] = revokeUserApiKey.mock.calls[0] as unknown as [
      unknown,
      unknown,
      { db: { organizations: unknown; realtimeConnections?: unknown } },
    ];
    expect(adapters.db.organizations).toBe(organizationRepository);
    expect(adapters.db.realtimeConnections).toBeUndefined();
    expect(endKeyRealtimeConnections).toHaveBeenCalledWith('key-1', req.logger);
  });

  it('propagates a service NotFoundError', async () => {
    revokeUserApiKey.mockRejectedValueOnce(new NotFoundError('API key not found'));
    const { req, res } = post('key-1');
    await expect(mockRefs.revokeHandler!(req, res)).rejects.toThrow(/not found/i);
  });
});

/**
 * Both writes happen after the key change has committed, so they go through the
 * best-effort wrapper with the request logger attached: a failed counter write
 * gets recorded, not turned into a 5xx the client will retry.
 */
describe('rotate and revoke - analytics is best effort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    revokeUserApiKey.mockResolvedValue(selfRevoke);
  });

  it('rotate logs through logEventSafe with the request logger', async () => {
    const { req, res } = post('key-1');
    await mockRefs.rotateHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(logEventSafe).toHaveBeenCalledWith(expect.anything(), expect.anything(), req.logger);
  });

  it('revoke logs through logEventSafe with the request logger', async () => {
    const { req, res } = post('key-1', { reason: 'rotated out' });
    await mockRefs.revokeHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(logEventSafe).toHaveBeenCalledWith(expect.anything(), expect.anything(), req.logger);
  });
});

describe('POST /api/user-api-keys/[id]/rotate - paid-only access switch', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects the rotation with 403 and never rotates when the setting denies the caller', async () => {
    isApiKeyAccessAllowedMock.mockResolvedValueOnce(false);
    const { req, res } = post('key-1');
    await expect(mockRefs.rotateHandler!(req, res)).rejects.toThrow('API keys require an active paid subscription');
    expect(rotateUserApiKey).not.toHaveBeenCalled();
  });
});

describe('rotating a key never carries an exchange client marker', () => {
  it('refuses a starter-only owner with 403 even when the key row names an exchange client', async () => {
    vi.clearAllMocks();
    resolveOwnedApiKey.mockResolvedValue({
      id: 'key-1',
      metadata: { createdFrom: 'oauth-exchange', oauthClientId: 'c' },
    });
    isApiKeyAccessAllowedMock.mockImplementation(
      async (_user: unknown, billing?: unknown) =>
        !!(billing as { oauthExchangeClientId?: string } | undefined)?.oauthExchangeClientId
    );
    const { req, res } = post('key-1');
    await expect(mockRefs.rotateHandler!(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(isApiKeyAccessAllowedMock.mock.calls[0][1]).not.toHaveProperty('oauthExchangeClientId');
    expect(rotateUserApiKey).not.toHaveBeenCalled();
    isApiKeyAccessAllowedMock.mockReset().mockResolvedValue(true);
  });
});

describe('rotation billing policy wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveOwnedApiKey.mockResolvedValue({ id: 'key-1' });
    isApiKeyAccessAllowedMock.mockResolvedValue(true);
  });

  it('authorizes the key before consulting subscription policy', async () => {
    resolveOwnedApiKey.mockResolvedValueOnce(null);
    const { req, res } = post('other-key');
    await expect(mockRefs.rotateHandler!(req, res)).rejects.toMatchObject({ statusCode: 404 });
    expect(isApiKeyAccessAllowedMock).not.toHaveBeenCalled();
    expect(rotateUserApiKey).not.toHaveBeenCalled();
  });

  it('passes organization billing and admin provisioning provenance from the authorized key', async () => {
    resolveOwnedApiKey.mockResolvedValueOnce({
      id: 'key-1',
      billingOwnerType: 'Organization',
      organizationId: 'org-1',
      metadata: { createdByUserId: 'provisioning-admin' },
    });
    const { req, res } = post('key-1');
    await mockRefs.rotateHandler!(req, res);
    expect(resolveOwnedApiKey).toHaveBeenCalledWith('admin-user', 'key-1', {
      db: { userApiKeys: userApiKeyRepository, organizations: organizationRepository },
    });
    expect(isApiKeyAccessAllowedMock).toHaveBeenCalledWith(
      req.user,
      {
        billingOwnerType: 'Organization',
        organizationId: 'org-1',
        createdByUserId: 'provisioning-admin',
      },
      req
    );
    expect(rotateUserApiKey).toHaveBeenCalledTimes(1);
  });
});

describe('rotate / revoke - org service account', () => {
  it('refuses both before reaching the service', async () => {
    rotateUserApiKey.mockClear();
    revokeUserApiKey.mockClear();
    resolveOwnedApiKey.mockClear();
    for (const handler of [mockRefs.rotateHandler!, mockRefs.revokeHandler!]) {
      const { req, res } = post('key-1');
      Object.assign(req, { user: { id: 'sa1', isSystem: true, serviceAccountOrganizationId: 'org-1' } });
      await expect(handler(req, res)).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(resolveOwnedApiKey).not.toHaveBeenCalled();
    expect(rotateUserApiKey).not.toHaveBeenCalled();
    expect(revokeUserApiKey).not.toHaveBeenCalled();
  });
});
