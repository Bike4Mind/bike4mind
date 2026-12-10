import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('@bike4mind/server-utils/auth/riskEvidence', () => ({
  requestRiskEvidenceRefresh: vi.fn(async () => 'queued'),
}));
import { createMocks } from 'node-mocks-http';

const { refreshSignupRiskScore } = vi.hoisted(() => ({ refreshSignupRiskScore: vi.fn(async () => undefined) }));
vi.mock('@server/auth/signupRiskScore', () => ({ refreshSignupRiskScore }));

/**
 * Mint-route embed branching: the host-aware origin screen (validateEmbedKeyOrigins,
 * run for real here), the 400 on a bad origin, and the forward-when-present rule
 * that fixed the silent-drop bug. The service is mocked - these assertions are about
 * what the route screens and forwards, not the service's own invariants.
 */

// PUBLISH_HOST is read from SERVER_DOMAIN at module load, so set it before imports.
vi.hoisted(() => {
  process.env.SERVER_DOMAIN = 'bike4mind.com';
});

const mockRefs = vi.hoisted(() => ({
  postHandler: null as null | ((req: any, res: any) => unknown),
  getHandler: null as null | ((req: any, res: any) => unknown),
}));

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
  const chain: any = {
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return chain;
    },
    post: (fn: any) => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const createUserApiKey = vi.hoisted(() =>
  vi.fn((_userId?: unknown, params?: Record<string, unknown>) => ({
    id: 'key-1',
    keyPrefix: 'b4m_live_abc1234',
    key: 'b4m_live_secretsecret',
    status: 'active',
    billingOwnerType: 'User',
    ...(params ?? {}),
  }))
);
const listUserApiKeys = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const listOrganizationApiKeys = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const findIdsAdministeredBy = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('@bike4mind/services/userApiKeyService', () => ({
  createUserApiKey,
  listUserApiKeys,
  listOrganizationApiKeys,
}));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', async importOriginal => {
  const root = await import('@bike4mind/database/auth');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    userApiKeyRepository: root.userApiKeyRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/AgentModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    agentRepository: root.agentRepository,
  };
});
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    organizationRepository: root.organizationRepository,
  };
});
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    userRepository: root.userRepository,
  };
});
vi.mock('@bike4mind/database/auth', () => ({ userApiKeyRepository: {} }));
const legacyWindow = vi.hoisted(() => ({ cutoff: null as Date | null, endsAt: null as Date | null }));
vi.mock('@bike4mind/server-utils/middlewares/apiKeyScopeGate', async importOriginal => ({
  ...(await importOriginal<object>()),
  LEGACY_API_KEY_WINDOW: legacyWindow,
}));
// findIdsAdministeredBy stays (GET org-list + POST org-billing auth use it);
// findById is added because the owner-scoped gate + GET now resolve owners.
const userRepository = vi.hoisted(() => ({ findById: vi.fn().mockResolvedValue({ id: 'owner' }) }));
// Embed mints validate the bound agent; default to one the minting user owns.
const agentFindById = vi.hoisted(() => vi.fn().mockResolvedValue({ id: 'agent-1', userId: 'u1' }));
const organizationFindById = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database', () => ({
  organizationRepository: { findIdsAdministeredBy, findById: organizationFindById },
  userRepository,
  // Bind-time agent-ownership adapter; overridden per-test where a mint binds one.
  agentRepository: { findById: agentFindById },
}));
const logEventSafe = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEventSafe }));

// The real gateEmbedBrandingWrite AND embedKeyOwnerHasEntitlement run; only the
// leaf entitlement source (getUserEntitlements) is stubbed, so these tests
// exercise the actual OWNER-scoped strip logic through the route (#891).
const getUserEntitlements = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({ getUserEntitlements }));

// Product-scope access of the minting user; every product on by default so the embed/org cases
// below are unaffected. The resolver itself is covered in server/entitlements/apiKeyScopeAccess.test.ts.
const scopeAccess = vi.hoisted(() => ({
  current: {
    hasOptiAccess: true,
    hasOverwatchAccess: true,
    hearthEnabled: true,
    bypass: false,
    entitlements: new Set<string>() as ReadonlySet<string>,
  },
}));
vi.mock('@server/entitlements/apiKeyScopeAccess', () => ({
  resolveApiKeyScopeAccess: vi.fn(async () => scopeAccess.current),
}));

// One contributed scope, so the merged catalog the route screens against holds a non-built-in row.
vi.mock('@bike4mind/server-utils/premium-generated/premiumApiKeyScopes.generated', () => ({
  premiumApiKeyScopes: [
    {
      value: 'acme:read',
      label: 'Acme: Read',
      description: 'Read Acme records',
      endpoints: ['GET /api/acme'],
      requiredEntitlement: 'acme:pro',
    },
  ],
}));
const requireStepUp = vi.hoisted(() => vi.fn(async (_req?: unknown) => undefined));
vi.mock('@server/auth/stepUp', () => ({ requireStepUp }));
const resolveApiKeyTrust = vi.hoisted(() => vi.fn().mockResolvedValue({ assessment: { status: 'trusted' } }));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({ resolveApiKeyTrust }));

import { ApiKeyScope, CreditHolderType } from '@bike4mind/common';
import { genericApiKeyScopesFor } from '@bike4mind/server-utils/app/constants/apiKeyScopes';
import { resolveApiKeyScopeAccess } from '@server/entitlements/apiKeyScopeAccess';
import { requestRiskEvidenceRefresh } from '@bike4mind/server-utils/auth/riskEvidence';
import '@pages/api/user-api-keys/index';

function post(body: unknown, opts: { isAdmin?: boolean } = {}) {
  const { req, res } = createMocks({ method: 'POST', body });
  (req as any).user = { id: 'u1', isAdmin: opts.isAdmin ?? false };
  (req as any).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
}

describe('POST /api/user-api-keys - embed-key minting', () => {
  beforeEach(() => createUserApiKey.mockClear());

  it('(a) mints a valid embed:chat key with normalized origins, agentId, and branding', async () => {
    const { req, res } = post({
      name: 'widget',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      allowedOrigins: ['https://example.com', 'https://Example.com', 'https://widgets.example.org'],
      branding: { displayName: 'Acme' },
    });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({
        agentId: 'agent-1',
        // validateEmbedKeyOrigins lowercased + deduped before forwarding.
        allowedOrigins: ['https://example.com', 'https://widgets.example.org'],
        branding: { displayName: 'Acme' },
      }),
      expect.anything()
    );
  });

  it('rescores the minting user after a key is created, and not when creation is refused', async () => {
    refreshSignupRiskScore.mockClear();
    const created = post({
      name: 'widget',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      allowedOrigins: ['https://example.com'],
    });
    await mockRefs.postHandler!(created.req, created.res);
    expect(refreshSignupRiskScore).toHaveBeenCalledWith('u1', created.req.logger);

    refreshSignupRiskScore.mockClear();
    const refused = post({ name: 'widget', scopes: ['embed:chat'], agentId: 'agent-1', allowedOrigins: 'nope' });
    await mockRefs.postHandler!(refused.req, refused.res).catch(() => undefined);
    expect(refreshSignupRiskScore).not.toHaveBeenCalled();
  });

  it('requests a risk evidence refresh after a key is created, and not when creation is refused or fails', async () => {
    vi.mocked(requestRiskEvidenceRefresh).mockClear();
    const created = post({
      name: 'widget',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      allowedOrigins: ['https://example.com'],
    });
    await mockRefs.postHandler!(created.req, created.res);
    expect(requestRiskEvidenceRefresh).toHaveBeenCalledWith('u1', 'api_key_created', expect.anything());

    vi.mocked(requestRiskEvidenceRefresh).mockClear();
    const refused = post({ name: 'widget', scopes: ['embed:chat'], agentId: 'agent-1', allowedOrigins: 'nope' });
    await mockRefs.postHandler!(refused.req, refused.res).catch(() => undefined);
    expect(requestRiskEvidenceRefresh).not.toHaveBeenCalled();

    createUserApiKey.mockRejectedValueOnce(new Error('service refused'));
    const failed = post({
      name: 'widget',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      allowedOrigins: ['https://example.com'],
    });
    await mockRefs.postHandler!(failed.req, failed.res).catch(() => undefined);
    expect(requestRiskEvidenceRefresh).not.toHaveBeenCalled();
  });

  it('(b) rejects a first-party (self) host origin with 400 and never calls the service', async () => {
    const { req, res } = post({
      name: 'self',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      allowedOrigins: ['https://app.bike4mind.com'],
    });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Bike4Mind host/i);
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  it('(a2) forwards spendCap alongside the other embed fields', async () => {
    const { req, res } = post({
      name: 'capped widget',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      spendCap: 5000,
    });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ agentId: 'agent-1', spendCap: 5000 }),
      expect.anything()
    );
  });

  it('(a3) an embed request with no organizationId forwards User billing (service enforces the org guard)', async () => {
    const { req, res } = post({ name: 'widget', scopes: ['embed:chat'], agentId: 'agent-1' });
    await mockRefs.postHandler!(req, res);
    // The route never injects org billing; it forwards billingOwnerType User + no
    // organizationId so the service coherence guard rejects the incoherent embed key.
    const [, forwarded] = createUserApiKey.mock.calls[0];
    expect(forwarded.billingOwnerType).toBe(CreditHolderType.User);
    expect(forwarded.organizationId).toBeUndefined();
  });

  it('(c2) a non-embed key carrying only spendCap still forwards it (service rejects, no silent drop)', async () => {
    const { req, res } = post({
      name: 'plain-capped',
      scopes: ['notebooks:read'],
      spendCap: 5000,
    });
    await mockRefs.postHandler!(req, res);
    expect(createUserApiKey).toHaveBeenCalledWith('u1', expect.objectContaining({ spendCap: 5000 }), expect.anything());
  });

  it('(c) regression guard: a non-embed key carrying allowedOrigins forwards them, not drops', async () => {
    const { req, res } = post({
      name: 'plain',
      scopes: ['notebooks:read'],
      allowedOrigins: ['https://example.com'],
    });
    await mockRefs.postHandler!(req, res);
    // The route forwards embed fields whenever present so the service can reject the
    // incoherent request; it must NOT silently drop them (the 5047b84a bug).
    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ allowedOrigins: ['https://example.com'] }),
      expect.anything()
    );
  });

  it('(d) rejects a non-array allowedOrigins with 400 (not a 500 TypeError)', async () => {
    const { req, res } = post({
      name: 'bad',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      allowedOrigins: 'https://example.com',
    });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/must be an array/i);
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  // The service is mocked, so these prove the ROUTE screens branding itself
  // (validateEmbedBranding) rather than relying on the service re-validation.
  it('(e) rejects branding with a javascript: logo URL and never calls the service', async () => {
    const { req, res } = post({
      name: 'bad',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      branding: { logoUrl: 'javascript:alert(1)' },
    });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Invalid branding/i);
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  it('(e2) rejects branding with a non-hex primaryColor and never calls the service', async () => {
    const { req, res } = post({
      name: 'bad',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      branding: { primaryColor: 'rgb(0,0,0)' },
    });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Invalid branding/i);
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  // Post-#891 the mint gate is OWNER-scoped: the new key's billing owner (the
  // minter for a personal key, the org billing owner for an org-billed key)
  // decides, not the acting caller - so an admin minting a key for an unentitled
  // owner cannot persist a hideBranding the read side would strip.
  describe('whitelabel write gate - owner-scoped (#891)', () => {
    const mintBody = (branding: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      name: 'widget',
      scopes: ['embed:chat'],
      agentId: 'agent-1',
      branding,
      ...extra,
    });

    beforeEach(() => {
      getUserEntitlements.mockReset();
      getUserEntitlements.mockResolvedValue([]); // owner not entitled by default
      userRepository.findById.mockReset();
      userRepository.findById.mockResolvedValue({ id: 'u1' });
      organizationFindById.mockReset();
      findIdsAdministeredBy.mockReset();
      findIdsAdministeredBy.mockResolvedValue([]);
    });

    it('strips hideBranding:true when the new key owner is unentitled, keeping other fields', async () => {
      const { req, res } = post(mintBody({ displayName: 'Acme', hideBranding: true }));
      await mockRefs.postHandler!(req, res);
      expect(res._getStatusCode()).toBe(201);
      expect(getUserEntitlements).toHaveBeenCalled();
      expect(createUserApiKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { displayName: 'Acme', hideBranding: false } }),
        expect.anything()
      );
    });

    it('preserves hideBranding:true when the new key owner is entitled', async () => {
      getUserEntitlements.mockResolvedValue(['embed:whitelabel']);
      const { req, res } = post(mintBody({ hideBranding: true }));
      await mockRefs.postHandler!(req, res);
      expect(createUserApiKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: true } }),
        expect.anything()
      );
    });

    it('strips hideBranding when owner resolution rejects (fail closed)', async () => {
      userRepository.findById.mockRejectedValue(new Error('lookup down'));
      const { req, res } = post(mintBody({ hideBranding: true }));
      await mockRefs.postHandler!(req, res);
      expect(createUserApiKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: false } }),
        expect.anything()
      );
    });

    it('never resolves the owner for branding without a hideBranding elevation', async () => {
      const { req, res } = post(mintBody({ primaryColor: '#336699' }));
      await mockRefs.postHandler!(req, res);
      expect(getUserEntitlements).not.toHaveBeenCalled();
      expect(createUserApiKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { primaryColor: '#336699' } }),
        expect.anything()
      );
    });

    // Org-billed mint by an admin: the entitlement is the ORG billing owner's,
    // not the admin minter's - so an admin (entitled or not) cannot white-label
    // an unentitled org's key. Closes the "admin mints an org key" hole.
    it('resolves the ORG billing owner (not the admin minter) for an org-billed mint', async () => {
      organizationFindById.mockResolvedValue({ userId: 'org-owner' });
      userRepository.findById.mockImplementation(async (id: string) => ({ id }));
      getUserEntitlements.mockImplementation(async (owner: any) => (owner?.id === 'u1' ? ['embed:whitelabel'] : []));
      const { req, res } = post(mintBody({ hideBranding: true }, { organizationId: 'org-1' }));
      (req as any).user = { id: 'u1', isAdmin: true }; // admin may bill any org
      await mockRefs.postHandler!(req, res);
      expect(organizationFindById).toHaveBeenCalledWith('org-1');
      expect(createUserApiKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: false }, billingOwnerType: CreditHolderType.Organization }),
        expect.anything()
      );
    });
  });
});

/**
 * Org-billed minting authorization. Passing organizationId mints an org-owned key
 * (billingOwnerType: Organization) - required for embed keys. Only an org admin
 * (owner/manager) or a platform admin may bill an org; everyone else is rejected.
 * This branch became reachable from the admin embed-key UI, so lock its contract.
 */
describe('POST /api/user-api-keys - org-billed authorization', () => {
  beforeEach(() => {
    createUserApiKey.mockClear();
    isApiKeyAccessAllowedMock.mockClear();
    findIdsAdministeredBy.mockResolvedValue([]);
  });

  it('lets a platform admin bill any org, forwarding Organization billing', async () => {
    findIdsAdministeredBy.mockResolvedValue([]);
    const { req, res } = post(
      { name: 'widget', scopes: ['embed:chat'], agentId: 'agent-1', organizationId: 'org-9' },
      { isAdmin: true }
    );
    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ organizationId: 'org-9', billingOwnerType: 'Organization', agentId: 'agent-1' }),
      expect.anything()
    );
  });

  it('lets a non-admin bill an org they administer', async () => {
    findIdsAdministeredBy.mockResolvedValue(['org-1']);
    const { req, res } = post({ name: 'widget', scopes: ['embed:chat'], agentId: 'agent-1', organizationId: 'org-1' });
    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ organizationId: 'org-1', billingOwnerType: 'Organization' }),
      expect.anything()
    );
  });

  it('rejects a non-admin billing an org they do not administer, without calling the service', async () => {
    findIdsAdministeredBy.mockResolvedValue([]);
    const { req, res } = post({ name: 'widget', scopes: ['embed:chat'], agentId: 'agent-1', organizationId: 'org-9' });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/permission/i);
    expect(isApiKeyAccessAllowedMock).not.toHaveBeenCalled();
    expect(createUserApiKey).not.toHaveBeenCalled();
  });
});

/**
 * List route: revoked keys must stay visible in the management UIs (#776). The
 * `includeDisabled` flag has to reach BOTH list calls - personal and org-billed -
 * or an org admin's revoked keys still vanish from the table.
 */
describe('GET /api/user-api-keys - revoked-key visibility', () => {
  beforeEach(() => {
    listUserApiKeys.mockClear();
    listOrganizationApiKeys.mockClear();
    findIdsAdministeredBy.mockResolvedValue(['org-1']);
  });

  function get(query: Record<string, string> = {}) {
    const { req, res } = createMocks({ method: 'GET', query });
    (req as any).user = { id: 'u1' };
    (res as any).json = vi.fn();
    return { req, res };
  }

  it('(a) threads includeDisabled=true to both the personal and org list calls', async () => {
    const { req, res } = get({ includeDisabled: 'true' });
    await mockRefs.getHandler!(req, res);

    expect(listUserApiKeys).toHaveBeenCalledWith('u1', expect.anything(), { includeDisabled: true });
    expect(listOrganizationApiKeys).toHaveBeenCalledWith('org-1', expect.anything(), { includeDisabled: true });
  });

  it('(b) defaults to active-only so the documented public API is unchanged', async () => {
    const { req, res } = get();
    await mockRefs.getHandler!(req, res);

    expect(listUserApiKeys).toHaveBeenCalledWith('u1', expect.anything(), { includeDisabled: false });
    expect(listOrganizationApiKeys).toHaveBeenCalledWith('org-1', expect.anything(), { includeDisabled: false });
  });
});

describe('GET /api/user-api-keys - legacy status', () => {
  const pre = { userId: 'u1', status: 'active', createdAt: new Date('2026-06-01T00:00:00Z') };

  beforeEach(() => {
    findIdsAdministeredBy.mockResolvedValue([]);
    legacyWindow.cutoff = null;
    legacyWindow.endsAt = null;
  });

  async function listKeys(keys: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
    listUserApiKeys.mockResolvedValueOnce(keys);
    const { req, res } = createMocks({ method: 'GET' });
    const json = vi.fn();
    Object.assign(req, { user: { id: 'u1' } });
    Object.assign(res, { json });
    await mockRefs.getHandler!(req, res);
    return json.mock.calls[0][0];
  }

  it('flags a key created before the cutoff with the end date, and not a newer one', async () => {
    legacyWindow.cutoff = new Date('2027-01-01T00:00:00Z');
    legacyWindow.endsAt = new Date('2099-01-01T00:00:00Z');

    const [older, newer] = await listKeys([
      { ...pre, id: 'k-older', scopes: [ApiKeyScope.AI_GENERATE] },
      { ...pre, id: 'k-newer', scopes: [ApiKeyScope.AI_GENERATE], createdAt: new Date('2027-02-01T00:00:00Z') },
    ]);

    expect(older).toMatchObject({ legacy: true, legacyEndsAt: legacyWindow.endsAt });
    expect(newer).toMatchObject({ legacy: false, legacyEndsAt: null });
  });

  it('flags every ordinary key with no date while the window is unset, never a confined key', async () => {
    const [ordinary, embed] = await listKeys([
      { ...pre, id: 'k-ordinary', scopes: [ApiKeyScope.AI_GENERATE] },
      { ...pre, id: 'k-embed', scopes: [ApiKeyScope.EMBED_CHAT] },
    ]);

    expect(ordinary).toMatchObject({ legacy: true, legacyEndsAt: null });
    expect(embed).toMatchObject({ legacy: false, legacyEndsAt: null });
  });
});

/**
 * Scope allowlist guard: the server rejects any scope outside USER_API_KEY_SCOPE_VALUES
 * regardless of the caller's admin status, so privileged scopes (admin:*, cc-bridge:connect,
 * overwatch-ingest:write) cannot be self-minted through this endpoint.
 */
describe('POST /api/user-api-keys - scope allowlist guard', () => {
  beforeEach(() => createUserApiKey.mockClear());

  it('rejects admin:* for a non-admin user with Scope not allowed', async () => {
    const { req, res } = post({ name: 'test', scopes: ['admin:*'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Scope not allowed/i);
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  it('rejects admin:* even for a platform admin user', async () => {
    const { req, res } = post({ name: 'test', scopes: ['admin:*'] }, { isAdmin: true });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Scope not allowed/i);
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  it('rejects overwatch-ingest:write (admin-provisioned only) from the user endpoint', async () => {
    const { req, res } = post({ name: 'ingest', scopes: ['overwatch-ingest:write'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Scope not allowed/i);
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  it.each([false, true])('rejects release-notes:write (admin-provisioned only) with isAdmin=%s', async isAdmin => {
    const { req, res } = post({ name: 'release', scopes: ['release-notes:write'] }, { isAdmin });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/Scope not allowed/i);
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  it('allows a valid self-service scope through (notebooks:read)', async () => {
    const { req, res } = post({ name: 'plain', scopes: ['notebooks:read'] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(createUserApiKey).toHaveBeenCalled();
  });

  // The service picks the per-user cap pool from metadata.createdFrom, so a body that could
  // set it would let a dashboard mint dodge the 10-key cap (see ApiKeyCapPool).
  it('ignores a body-supplied metadata, so a dashboard mint cannot claim the oauth-exchange cap pool', async () => {
    const { req, res } = post({
      name: 'plain',
      scopes: ['notebooks:read'],
      metadata: { createdFrom: 'oauth-exchange', oauthClientId: 'spoofed-client' },
    });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    const [, forwarded] = createUserApiKey.mock.calls[0];
    expect(forwarded.metadata.createdFrom).toBe('dashboard');
    expect(forwarded.metadata).not.toHaveProperty('oauthClientId');
  });

  it('allows embed:chat through the user endpoint', async () => {
    const { req, res } = post({ name: 'widget', scopes: ['embed:chat'], agentId: 'a1' });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(createUserApiKey).toHaveBeenCalled();
  });
});

/**
 * List route computes `ownerHasWhitelabel` per embed key (#891) so the Configure
 * UI gates the toggle on the OWNER's plan, not the viewer's. The finders return
 * hydrated Mongoose docs whose toJSON emits only schema paths, so the handler
 * must serialize BEFORE attaching the computed field - the fixture below mimics
 * that (own props != toJSON output) to guard the serialize-first requirement.
 */
describe('GET /api/user-api-keys - ownerHasWhitelabel (#891)', () => {
  // A doc the handler reads directly (id/scopes/userId/billing*) via own props,
  // but whose response body comes only from toJSON - which emits an extra
  // `serialized` marker absent from the own props. A handler that spread the doc
  // instead of serializing would drop `serialized`, failing the assertion.
  const hydrated = (own: Record<string, unknown>) => ({ ...own, toJSON: () => ({ ...own, serialized: true }) });

  beforeEach(() => {
    listUserApiKeys.mockReset();
    listOrganizationApiKeys.mockReset().mockResolvedValue([]);
    findIdsAdministeredBy.mockReset().mockResolvedValue([]);
    getUserEntitlements
      .mockReset()
      .mockImplementation(async (owner: any) => (owner?.id === 'ownerA' ? ['embed:whitelabel'] : []));
    userRepository.findById.mockReset().mockImplementation(async (id: string) => ({ id }));
  });

  function get() {
    const { req, res } = createMocks({ method: 'GET', query: {} });
    (req as any).user = { id: 'u1' };
    (res as any).json = vi.fn();
    return { req, res };
  }

  it('attaches ownerHasWhitelabel per embed key by owner, and omits it for non-embed keys', async () => {
    listUserApiKeys.mockResolvedValue([
      hydrated({ id: 'k-entitled', scopes: ['embed:chat'], userId: 'ownerA' }),
      hydrated({ id: 'k-unentitled', scopes: ['embed:chat'], userId: 'ownerB' }),
      hydrated({ id: 'k-plain', scopes: ['notebooks:read'], userId: 'ownerA' }),
    ]);
    const { req, res } = get();
    await mockRefs.getHandler!(req, res);

    const payload = (res as any).json.mock.calls[0][0];
    const byId = Object.fromEntries(payload.map((k: any) => [k.id, k]));
    // Serialized via toJSON (not a raw doc spread), so the marker survives.
    expect(byId['k-entitled'].serialized).toBe(true);
    expect(byId['k-entitled'].ownerHasWhitelabel).toBe(true);
    expect(byId['k-unentitled'].ownerHasWhitelabel).toBe(false);
    // Non-embed key: no owner lookup, field omitted entirely.
    expect(byId['k-plain']).not.toHaveProperty('ownerHasWhitelabel');
  });

  it('resolves each distinct owner once even across many keys (per-owner cache)', async () => {
    listUserApiKeys.mockResolvedValue([
      hydrated({ id: 'k1', scopes: ['embed:chat'], userId: 'ownerA' }),
      hydrated({ id: 'k2', scopes: ['embed:chat'], userId: 'ownerA' }),
      hydrated({ id: 'k3', scopes: ['embed:chat'], userId: 'ownerB' }),
    ]);
    const { req, res } = get();
    await mockRefs.getHandler!(req, res);
    // Two distinct owners -> two resolutions, not three.
    expect(userRepository.findById).toHaveBeenCalledTimes(2);
  });
});

/**
 * The analytics write happens after the key change has committed, so it goes
 * through the best-effort wrapper with the request logger attached: a failed
 * counter write gets recorded, not turned into a 5xx the client will retry.
 */
describe('POST /api/user-api-keys - analytics is best effort', () => {
  it('logs the mint through logEventSafe with the request logger', async () => {
    const { req, res } = post({ name: 'k', scopes: [] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(logEventSafe).toHaveBeenCalledWith(expect.anything(), expect.anything(), req.logger);
  });
});

describe('POST /api/user-api-keys - MCP key is session-only', () => {
  beforeEach(() => createUserApiKey.mockClear());

  it('forwards the flag and ceiling from a session caller', async () => {
    const { req, res } = post({
      name: 'mcp',
      scopes: ['me:read'],
      explicitScopeOnly: true,
      exposureCeiling: 'organization',
    });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ explicitScopeOnly: true, exposureCeiling: 'organization' }),
      expect.anything()
    );
  });

  it.each([{ explicitScopeOnly: true }, { exposureCeiling: 'public' }])(
    'refuses an API-key caller sending %o, without calling the service',
    async extra => {
      const { req, res } = post({ name: 'mcp', scopes: ['me:read'], ...extra });
      (req as { apiKeyInfo?: unknown }).apiKeyInfo = { scopes: ['me:read'] };
      await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({ statusCode: 403 });
      expect(createUserApiKey).not.toHaveBeenCalled();
    }
  );

  it('forwards neither field for an ordinary mint', async () => {
    const { req, res } = post({ name: 'k', scopes: ['me:read'] });
    await mockRefs.postHandler!(req, res);
    const [, forwarded] = createUserApiKey.mock.calls[0];
    expect(forwarded).not.toHaveProperty('explicitScopeOnly');
    expect(forwarded).not.toHaveProperty('exposureCeiling');
  });
});

// Wiring only: the containment rule itself is covered by the service's create.test.ts.
describe('POST /api/user-api-keys - caller key scopes forwarded for containment', () => {
  beforeEach(() => createUserApiKey.mockClear());

  it('forwards callerScopes undefined for a browser/JWT caller', async () => {
    const { req, res } = post({ name: 'k', scopes: ['files:write'] });
    await mockRefs.postHandler!(req, res);

    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ callerScopes: undefined })
    );
  });

  it("forwards the authenticating key's scopes for an API-key caller", async () => {
    const { req, res } = post({ name: 'k', scopes: ['files:write'] });
    (req as any).apiKeyInfo = { scopes: ['ai:generate'] };
    await mockRefs.postHandler!(req, res);

    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ callerScopes: ['ai:generate'] })
    );
  });

  it('forwards an empty array (deny) for an API-key caller whose key has no scopes', async () => {
    const { req, res } = post({ name: 'k', scopes: ['files:write'] });
    (req as any).apiKeyInfo = {};
    await mockRefs.postHandler!(req, res);

    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ callerScopes: [] })
    );
  });

  it("forwards the authenticating key's expiresAt as callerExpiresAt", async () => {
    const expiresAt = new Date('2027-01-01');
    const { req, res } = post({ name: 'k', scopes: ['files:write'] });
    (req as any).apiKeyInfo = { scopes: ['ai:generate'], expiresAt };
    await mockRefs.postHandler!(req, res);

    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ callerExpiresAt: expiresAt })
    );
  });
});

describe('POST /api/user-api-keys - product scope entitlement', () => {
  beforeEach(() => {
    createUserApiKey.mockClear();
    scopeAccess.current = {
      hasOptiAccess: false,
      hasOverwatchAccess: false,
      hearthEnabled: false,
      bypass: false,
      entitlements: new Set<string>(),
    };
  });

  // Scopes gated by the access flag alone, derived from the registry rather than named.
  const offeredFor = (hasOptiAccess: boolean) =>
    genericApiKeyScopesFor({
      hasOptiAccess,
      hasOverwatchAccess: true,
      hearthEnabled: true,
      bypass: false,
      entitlements: new Set<string>(),
    }).map(s => s.value as string);
  const flagGated = offeredFor(true).filter(value => !offeredFor(false).includes(value));

  it('derives at least one scope gated by the access flag', () => {
    expect(flagGated.length).toBeGreaterThan(0);
  });

  it.each(['hearth:read', 'overwatch:read', 'marketing-reports:write', ...flagGated])(
    'refuses %s to a user without that product and never calls the service',
    async scope => {
      const { req, res } = post({ name: 'k', scopes: ['me:read', scope] });
      await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(`Scope not available on your account: ${scope}`);
      expect(createUserApiKey).not.toHaveBeenCalled();
    }
  );

  it('mints a product scope once the user has the product', async () => {
    scopeAccess.current = { ...scopeAccess.current, hearthEnabled: true };
    const { req, res } = post({ name: 'k', scopes: ['hearth:read'] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
  });

  it('mints ungated scopes without any product', async () => {
    const { req, res } = post({ name: 'k', scopes: ['me:read', 'files:read'] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
  });

  it('mints both Bob scopes without any product', async () => {
    // Every signed-in account can use Bob, so neither scope waits on a product flag.
    const { req, res } = post({ name: 'k', scopes: ['bob:read', 'bob:run'] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ scopes: ['bob:read', 'bob:run'] }),
      expect.anything()
    );
  });
});

describe('POST /api/user-api-keys - persona mint scope', () => {
  beforeEach(() => {
    createUserApiKey.mockClear();
    requireStepUp.mockReset();
    requireStepUp.mockResolvedValue(undefined);
    scopeAccess.current = { ...scopeAccess.current, bypass: true };
  });

  it('requires step-up before minting a key that holds personas:mint', async () => {
    const { req, res } = post({ name: 'qa-bot', scopes: ['me:read', 'personas:mint'] });
    await mockRefs.postHandler!(req, res);
    expect(requireStepUp).toHaveBeenCalledWith(req);
    expect(res._getStatusCode()).toBe(201);
    expect(createUserApiKey).toHaveBeenCalled();
  });

  it('mints nothing when step-up is refused', async () => {
    requireStepUp.mockRejectedValue(new Error('step-up required'));
    const { req, res } = post({ name: 'qa-bot', scopes: ['personas:mint'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow('step-up required');
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  it('does not ask for step-up on a key without personas:mint', async () => {
    const { req, res } = post({ name: 'k', scopes: ['me:read', 'files:read'] });
    await mockRefs.postHandler!(req, res);
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(res._getStatusCode()).toBe(201);
  });

  it('refuses personas:mint to a user who is not offered it, before any step-up', async () => {
    scopeAccess.current = { ...scopeAccess.current, bypass: false };
    const { req, res } = post({ name: 'qa-bot', scopes: ['personas:mint'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow('Scope not available on your account: personas:mint');
    expect(requireStepUp).not.toHaveBeenCalled();
    expect(createUserApiKey).not.toHaveBeenCalled();
  });
});

describe('POST /api/user-api-keys - contributed scopes', () => {
  beforeEach(() => {
    createUserApiKey.mockClear();
    scopeAccess.current = {
      hasOptiAccess: false,
      hasOverwatchAccess: false,
      hearthEnabled: false,
      bypass: false,
      entitlements: new Set<string>(),
    };
  });

  it('mints a contributed scope for a user holding its entitlement, passing the merged predicate', async () => {
    scopeAccess.current = { ...scopeAccess.current, entitlements: new Set(['acme:pro']) };
    const { req, res } = post({ name: 'k', scopes: ['acme:read'] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
    const adapters = createUserApiKey.mock.calls[0][2] as unknown as { isKnownScope: (v: string) => boolean };
    expect(adapters.isKnownScope('acme:read')).toBe(true);
    expect(adapters.isKnownScope('acme:write')).toBe(false);
  });

  it('mints a contributed scope for an admin or developer without the entitlement', async () => {
    scopeAccess.current = { ...scopeAccess.current, bypass: true };
    const { req, res } = post({ name: 'k', scopes: ['acme:read'] });
    await mockRefs.postHandler!(req, res);
    expect(res._getStatusCode()).toBe(201);
  });

  it('refuses a contributed scope with 403 to a user without its entitlement', async () => {
    const { req, res } = post({ name: 'k', scopes: ['acme:read'] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({
      statusCode: 403,
      message: 'Scope not available on your account: acme:read',
    });
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  it('does not mint when the caller entitlement lookup fails', async () => {
    const failure = new Error('entitlement lookup unavailable');
    vi.mocked(resolveApiKeyScopeAccess).mockRejectedValueOnce(failure);
    const { req, res } = post({ name: 'k', scopes: ['acme:read'] });

    await expect(mockRefs.postHandler!(req, res)).rejects.toBe(failure);
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  it.each([['acme:write'], ['']])('refuses %j with the allowlist 400 before any entitlement check', async scope => {
    scopeAccess.current = { ...scopeAccess.current, bypass: true };
    const { req, res } = post({ name: 'k', scopes: [scope] });
    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({
      statusCode: 400,
      message: `Scope not allowed: ${scope}`,
    });
    expect(createUserApiKey).not.toHaveBeenCalled();
  });

  // The route only screens what it is given; the service owns the empty and non-array refusals
  // (see contributedScopes.e2e.test.ts beside this file).
  it.each([[[]], ['acme:read']])('leaves %j to the service rather than refusing it here', async scopes => {
    const { req, res } = post({ name: 'k', scopes });
    await mockRefs.postHandler!(req, res);
    expect(createUserApiKey).toHaveBeenCalledWith('u1', expect.objectContaining({ scopes }), expect.anything());
  });
});

describe('POST /api/user-api-keys - trust gate', () => {
  beforeEach(() => {
    createUserApiKey.mockClear();
    resolveApiKeyTrust.mockClear();
    findIdsAdministeredBy.mockResolvedValue([]);
  });

  it("hands the caller's trust assessment to the service, which enforces it", async () => {
    const assessment = { status: 'untrusted', reason: 'email_unverified' };
    resolveApiKeyTrust.mockResolvedValueOnce({ assessment });
    const { req, res } = post({ name: 'k', scopes: ['ai:chat'] });

    await mockRefs.postHandler!(req, res);

    expect(resolveApiKeyTrust).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'u1' }), expect.anything());
    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ trust: assessment })
    );
  });

  it('skips the trust assessment for an org-billed mint and passes trust undefined', async () => {
    findIdsAdministeredBy.mockResolvedValue(['org-1']);
    const { req, res } = post({ name: 'widget', scopes: ['embed:chat'], agentId: 'agent-1', organizationId: 'org-1' });

    await mockRefs.postHandler!(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(resolveApiKeyTrust).not.toHaveBeenCalled();
    expect(createUserApiKey).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ trust: undefined })
    );
  });
});

describe('POST /api/user-api-keys - paid-only access switch', () => {
  beforeEach(() => {
    createUserApiKey.mockClear();
    isApiKeyAccessAllowedMock.mockReset().mockResolvedValue(true);
    resolveApiKeyTrust.mockClear();
  });

  it('rejects the mint with 403 and never calls the service when the setting denies the caller', async () => {
    isApiKeyAccessAllowedMock.mockResolvedValueOnce(false);
    const { req, res } = post({ name: 'k', scopes: ['notebooks:read'] });
    const error = await mockRefs.postHandler!(req, res).catch((e: unknown) => e);
    expect(error).toMatchObject({ statusCode: 403, message: 'API keys require an active paid subscription' });
    expect(createUserApiKey).not.toHaveBeenCalled();
    expect(resolveApiKeyTrust).not.toHaveBeenCalled();
  });

  it('hands the gate the requested scopes, MCP flag and ceiling, so a free owner is judged per scope', async () => {
    mintedKeyShapeMock.mockClear();
    const { req, res } = post({
      name: 'k',
      scopes: ['me:read', 'notebooks:read'],
      explicitScopeOnly: true,
      exposureCeiling: 'private',
    });
    await mockRefs.postHandler!(req, res);
    expect(mintedKeyShapeMock).toHaveBeenCalledWith({
      scopes: ['me:read', 'notebooks:read'],
      explicitScopeOnly: true,
      exposureCeiling: 'private',
    });
  });

  it('judges a personal mint with no billing ref', async () => {
    const { req, res } = post({ name: 'k', scopes: ['me:read'], explicitScopeOnly: true });
    await mockRefs.postHandler!(req, res);
    expect(isApiKeyAccessAllowedMock).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'u1' }), undefined, req);
  });

  it('treats a non-boolean MCP flag as a non-MCP key', async () => {
    mintedKeyShapeMock.mockClear();
    const { req, res } = post({ name: 'k', scopes: ['me:read'], explicitScopeOnly: 'true' });
    await mockRefs.postHandler!(req, res).catch(() => undefined);
    expect(mintedKeyShapeMock).toHaveBeenCalledWith(expect.objectContaining({ explicitScopeOnly: false }));
  });

  it('answers an unauthorized org-billed mint with the org-permission 403 before reading any plan', async () => {
    const { req, res } = post({ name: 'k', scopes: ['notebooks:read'], organizationId: 'someone-elses-org' });
    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(/permission to mint API keys billed/);
    expect(isApiKeyAccessAllowedMock).not.toHaveBeenCalled();
  });

  it('passes the org as billing owner for an org-billed mint', async () => {
    const { req, res } = post({ name: 'k', scopes: ['notebooks:read'], organizationId: 'org-9' }, { isAdmin: true });
    await mockRefs.postHandler!(req, res);
    expect(isApiKeyAccessAllowedMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u1' }),
      {
        billingOwnerType: CreditHolderType.Organization,
        organizationId: 'org-9',
      },
      req
    );
  });
});

describe('/api/user-api-keys - org service account', () => {
  // An org-owned key authenticates as its org's service account, which holds all of the org's keys.
  it('refuses to list or mint keys for it', async () => {
    listUserApiKeys.mockClear();
    createUserApiKey.mockClear();
    const serviceAccount = { id: 'sa1', isAdmin: false, isSystem: true, serviceAccountOrganizationId: 'org-1' };

    const listing = createMocks({ method: 'GET', query: {} });
    Object.assign(listing.req, { user: serviceAccount });
    await expect(mockRefs.getHandler!(listing.req, listing.res)).rejects.toMatchObject({ statusCode: 403 });

    const { req, res } = post({ name: 'k', scopes: ['ai:chat'] });
    Object.assign(req, { user: serviceAccount });
    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({ statusCode: 403 });

    expect(listUserApiKeys).not.toHaveBeenCalled();
    expect(createUserApiKey).not.toHaveBeenCalled();
  });
});
