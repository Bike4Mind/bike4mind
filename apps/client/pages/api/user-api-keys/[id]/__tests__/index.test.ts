import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * PATCH /api/user-api-keys/[id] (embed-key configure, Phase E): the "nothing to
 * update" guard, the host-aware origin screen (validateEmbedKeyOrigins, run for
 * real here), and the analytics `updatedFields` that reflects only the fields
 * actually sent. Plus DELETE on the same route: the id guard, the adapters it
 * threads, and the DELETED event. The services are mocked - these assertions are
 * about what the route screens, forwards, and logs, not the services' own
 * invariants (the revoked-only rule is covered in delete.test.ts).
 */

// PUBLISH_HOST is read from SERVER_DOMAIN at module load, so set it before imports.
vi.hoisted(() => {
  process.env.SERVER_DOMAIN = 'bike4mind.com';
});

const mockRefs = vi.hoisted(() => ({
  patchHandler: null as null | ((req: any, res: any) => unknown),
  deleteHandler: null as null | ((req: any, res: any) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    get: () => chain,
    post: () => chain,
    patch: (fn: any) => {
      mockRefs.patchHandler = fn;
      return chain;
    },
    delete: (fn: any) => {
      mockRefs.deleteHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const updateEmbedKey = vi.hoisted(() =>
  vi.fn((_userId?: unknown, params?: Record<string, unknown>) => ({
    id: (params as any)?.keyId ?? 'key-1',
    name: 'widget',
    agentId: (params as any)?.agentId,
    allowedOrigins: (params as any)?.allowedOrigins,
    branding: (params as any)?.branding,
  }))
);
// updateEmbedKey is stubbed (these tests are about what the route screens and
// forwards), but resolveOwnedApiKey is the REAL one: the branding-owner read is
// the site that must not drift from the service's resolution, so stubbing it
// here would make the org-admin assertions below vacuous.
const deleteUserApiKey = vi.hoisted(() => vi.fn().mockResolvedValue({ name: 'widget' }));
vi.mock('@bike4mind/services/userApiKeyService', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services/userApiKeyService')>();
  return { updateEmbedKey, deleteUserApiKey, resolveOwnedApiKey: actual.resolveOwnedApiKey };
});
// The route reads the stored key via findByUserIdAndId - both for the branding
// echo-vs-elevation decision and (post-#891) for the owner ref the gate resolves.
// Default to no stored key.
const userApiKeyRepository = vi.hoisted(() => ({
  findByUserIdAndId: vi.fn().mockResolvedValue(null),
  // The branding-owner read falls back to the org-admin resolver on a minter miss,
  // mirroring updateEmbedKey; default to no org-admin match.
  findByOrganizationIdsAndId: vi.fn().mockResolvedValue(null),
}));
vi.mock('@bike4mind/database/auth', () => ({ userApiKeyRepository }));
const logEventSafe = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEventSafe }));

// The real gateEmbedBrandingWrite AND embedKeyOwnerHasEntitlement run; only the
// leaf entitlement source (getUserEntitlements) and the owner-doc lookups are
// stubbed, so these tests exercise the actual OWNER-scoped strip logic through
// the route - a caller's isAdmin no longer bypasses, only the resolved owner's
// plan counts (#891).
const getUserEntitlements = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({ getUserEntitlements }));
const userRepository = vi.hoisted(() => ({ findById: vi.fn() }));
// Rebinding an embed key validates the target agent; default to an owned one.
const agentRepository = vi.hoisted(() => ({
  findById: vi.fn().mockResolvedValue({ id: 'agent-1', userId: 'u1', organizationId: 'org-1' }),
}));
const organizationRepository = vi.hoisted(() => ({
  findById: vi.fn(),
  findIdsAdministeredBy: vi.fn().mockResolvedValue([]),
}));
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
vi.mock('@bike4mind/database', () => ({ organizationRepository, userRepository, agentRepository }));
const validateEmbedDataSources = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@server/embed/embedDataSources', () => ({ validateEmbedDataSources }));

import { ConflictError, CreditHolderType } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import '@pages/api/user-api-keys/[id]/index';

function patch(id: string | undefined, body: unknown) {
  const { req, res } = createMocks({ method: 'PATCH', query: id === undefined ? {} : { id }, body });
  (req as any).user = { id: 'u1', isAdmin: false };
  (req as any).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
}

function del(id: string | undefined) {
  const { req, res } = createMocks({ method: 'DELETE', query: id === undefined ? {} : { id } });
  (req as any).user = { id: 'u1', isAdmin: false };
  (req as any).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
}

describe('DELETE /api/user-api-keys/[id] - remove a revoked key', () => {
  beforeEach(() => {
    deleteUserApiKey.mockClear();
    logEventSafe.mockClear();
  });

  it('forwards the key id with both adapters and logs the DELETED event', async () => {
    const { req, res } = del('key-1');
    await mockRefs.deleteHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(deleteUserApiKey).toHaveBeenCalledWith(
      'u1',
      { keyId: 'key-1' },
      // The org adapter must be threaded or the service's org-admin fallback
      // would have no dependency to resolve with.
      { db: { userApiKeys: userApiKeyRepository, organizations: organizationRepository } }
    );
    expect(logEventSafe).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { keyId: 'key-1', name: 'widget' } }),
      expect.anything(),
      expect.anything()
    );
  });

  it('logs the deletion through logEventSafe with the request logger', async () => {
    const { req, res } = del('key-1');
    await mockRefs.deleteHandler!(req, res);

    expect(logEventSafe).toHaveBeenCalledWith(expect.anything(), expect.anything(), req.logger);
  });

  it('rejects a missing key id with 400 and never calls the service', async () => {
    const { req, res } = del(undefined);
    await expect(mockRefs.deleteHandler!(req, res)).rejects.toThrow(/Invalid key ID/i);
    expect(deleteUserApiKey).not.toHaveBeenCalled();
  });

  it('propagates a service refusal without logging a deletion', async () => {
    deleteUserApiKey.mockRejectedValueOnce(new ConflictError('Revoke this API key before deleting it'));
    const { req, res } = del('key-1');

    await expect(mockRefs.deleteHandler!(req, res)).rejects.toThrow(/Revoke this API key/i);
    expect(logEventSafe).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/user-api-keys/[id] - embed-key configure', () => {
  beforeEach(() => {
    updateEmbedKey.mockClear();
    logEventSafe.mockClear();
  });

  it('updates the provided fields with normalized origins and returns 200', async () => {
    const { req, res } = patch('key-1', {
      agentId: 'agent-2',
      allowedOrigins: ['https://example.com', 'https://Example.com'],
      branding: { displayName: 'Acme' },
    });
    await mockRefs.patchHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(updateEmbedKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({
        keyId: 'key-1',
        agentId: 'agent-2',
        // validateEmbedKeyOrigins lowercased + deduped before forwarding.
        allowedOrigins: ['https://example.com'],
        branding: { displayName: 'Acme' },
      }),
      expect.anything()
    );
  });

  it('logs only the fields actually sent in updatedFields', async () => {
    const { req, res } = patch('key-1', { agentId: 'agent-2' });
    await mockRefs.patchHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(logEventSafe).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ updatedFields: ['agentId'] }) }),
      expect.anything(),
      expect.anything()
    );
  });

  it('forwards identifiedOnly alone (false counts as a change) and logs it', async () => {
    const { req, res } = patch('key-1', { identifiedOnly: false });
    await mockRefs.patchHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(updateEmbedKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ keyId: 'key-1', identifiedOnly: false }),
      expect.anything()
    );
    expect(logEventSafe).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ updatedFields: ['identifiedOnly'] }) }),
      expect.anything(),
      expect.anything()
    );
  });

  it('rejects an empty body with 400 (nothing to update) and never calls the service', async () => {
    const { req, res } = patch('key-1', {});
    await expect(mockRefs.patchHandler!(req, res)).rejects.toThrow(/Nothing to update/i);
    expect(updateEmbedKey).not.toHaveBeenCalled();
  });

  it('does not update an MCP key flag or ceiling: a body carrying only them is nothing to update', async () => {
    const { req, res } = patch('key-1', { exposureCeiling: 'public', explicitScopeOnly: false });
    await expect(mockRefs.patchHandler!(req, res)).rejects.toThrow(/Nothing to update/i);
    expect(updateEmbedKey).not.toHaveBeenCalled();
  });

  it('rejects a missing key id with 400', async () => {
    const { req, res } = patch(undefined, { agentId: 'agent-2' });
    await expect(mockRefs.patchHandler!(req, res)).rejects.toThrow(/Invalid key ID/i);
    expect(updateEmbedKey).not.toHaveBeenCalled();
  });

  it('rejects a first-party (self) host origin with 400 and never calls the service', async () => {
    const { req, res } = patch('key-1', { allowedOrigins: ['https://app.bike4mind.com'] });
    await expect(mockRefs.patchHandler!(req, res)).rejects.toThrow(/Bike4Mind host/i);
    expect(updateEmbedKey).not.toHaveBeenCalled();
  });

  it('rejects a malformed (non-https) origin with 400 and never calls the service', async () => {
    const { req, res } = patch('key-1', { allowedOrigins: ['http://example.com'] });
    await expect(mockRefs.patchHandler!(req, res)).rejects.toThrow(/Invalid embed origin/i);
    expect(updateEmbedKey).not.toHaveBeenCalled();
  });

  // The service is mocked, so these prove the ROUTE screens branding itself
  // (validateEmbedBranding) rather than relying on the service re-validation.
  it('rejects branding with a javascript: logo URL and never calls the service', async () => {
    const { req, res } = patch('key-1', { branding: { logoUrl: 'javascript:alert(1)' } });
    await expect(mockRefs.patchHandler!(req, res)).rejects.toThrow(/Invalid branding/i);
    expect(updateEmbedKey).not.toHaveBeenCalled();
  });

  it('rejects branding with a non-hex primaryColor and never calls the service', async () => {
    const { req, res } = patch('key-1', { branding: { primaryColor: 'red;}body{}' } });
    await expect(mockRefs.patchHandler!(req, res)).rejects.toThrow(/Invalid branding/i);
    expect(updateEmbedKey).not.toHaveBeenCalled();
  });

  // Post-#891 the write gate is OWNER-scoped: it authorizes the hideBranding
  // elevation against the key's billing owner (same rule as the serve/read gate)
  // rather than the acting caller, so an admin/developer can no longer persist a
  // hideBranding the read side would strip.
  describe('whitelabel write gate - owner-scoped (#891)', () => {
    const OWNER = 'owner-1';
    beforeEach(() => {
      getUserEntitlements.mockReset();
      getUserEntitlements.mockResolvedValue([]); // owner not entitled by default
      userRepository.findById.mockReset();
      userRepository.findById.mockResolvedValue({ id: OWNER });
      organizationRepository.findById.mockReset();
      organizationRepository.findIdsAdministeredBy.mockReset();
      organizationRepository.findIdsAdministeredBy.mockResolvedValue([]);
      userApiKeyRepository.findByUserIdAndId.mockReset();
      userApiKeyRepository.findByOrganizationIdsAndId.mockReset();
      userApiKeyRepository.findByOrganizationIdsAndId.mockResolvedValue(null);
      // Personal key owned by OWNER, no stored hideBranding.
      userApiKeyRepository.findByUserIdAndId.mockResolvedValue({ userId: OWNER, branding: undefined });
    });

    // The whole point of the owner-lookup warning is naming the key whose
    // branding got silently stripped, so the route must pass the resolved key's
    // id all the way down rather than leaving the log to say "(unsaved key)".
    it('names the resolved key in the warning when the owner lookup fails', async () => {
      const warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => {});
      userApiKeyRepository.findByUserIdAndId.mockResolvedValue({
        id: 'key-42',
        userId: OWNER,
        branding: undefined,
      });
      getUserEntitlements.mockRejectedValue(new Error('db down'));

      const { req, res } = patch('key-42', { branding: { hideBranding: true } });
      await mockRefs.patchHandler!(req, res);

      expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ keyId: 'key-42' }));
      // Fails closed: the unverifiable elevation is still stripped.
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: false } }),
        expect.anything()
      );
      warn.mockRestore();
    });

    it('strips hideBranding:true when the key OWNER is unentitled, keeping other fields', async () => {
      const { req, res } = patch('key-1', { branding: { displayName: 'Acme', hideBranding: true } });
      await mockRefs.patchHandler!(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(getUserEntitlements).toHaveBeenCalled();
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { displayName: 'Acme', hideBranding: false } }),
        expect.anything()
      );
    });

    // The core #891 regression: an admin CALLER no longer bypasses the gate. Only
    // the resolved owner's plan decides, so an admin configuring a key for an
    // unentitled owner cannot persist a hideBranding:true the read side strips.
    it('strips hideBranding:true even when the CALLER is a Super Admin, if the owner is unentitled', async () => {
      const { req, res } = patch('key-1', { branding: { hideBranding: true } });
      (req as any).user = { id: 'u1', isAdmin: true };
      await mockRefs.patchHandler!(req, res);
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: false } }),
        expect.anything()
      );
    });

    it('preserves hideBranding:true when the key OWNER is entitled', async () => {
      getUserEntitlements.mockResolvedValue(['embed:whitelabel']);
      const { req, res } = patch('key-1', { branding: { hideBranding: true } });
      await mockRefs.patchHandler!(req, res);
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: true } }),
        expect.anything()
      );
    });

    // An org-billed key's entitlement is the org billing owner's, never the
    // minter's - a minter entitled personally cannot white-label an unentitled org.
    it('resolves the ORG billing owner (not the minter) for an org-billed key', async () => {
      userApiKeyRepository.findByUserIdAndId.mockResolvedValue({
        userId: 'minter',
        billingOwnerType: CreditHolderType.Organization,
        organizationId: 'org-1',
        branding: undefined,
      });
      organizationRepository.findById.mockResolvedValue({ userId: 'org-owner' });
      userRepository.findById.mockImplementation(async (id: string) => ({ id }));
      getUserEntitlements.mockImplementation(async (owner: any) =>
        owner?.id === 'minter' ? ['embed:whitelabel'] : []
      );
      const { req, res } = patch('key-1', { branding: { hideBranding: true } });
      await mockRefs.patchHandler!(req, res);
      expect(organizationRepository.findById).toHaveBeenCalledWith('org-1');
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: false } }),
        expect.anything()
      );
    });

    it('strips hideBranding when owner resolution rejects (fail closed)', async () => {
      userRepository.findById.mockRejectedValue(new Error('lookup down'));
      const { req, res } = patch('key-1', { branding: { hideBranding: true } });
      await mockRefs.patchHandler!(req, res);
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: false } }),
        expect.anything()
      );
    });

    it('strips hideBranding when the caller neither minted nor administers the key (fail closed)', async () => {
      userApiKeyRepository.findByUserIdAndId.mockResolvedValue(null);
      // Org-admin fallback also misses (caller administers nothing).
      const { req, res } = patch('key-1', { branding: { hideBranding: true } });
      await mockRefs.patchHandler!(req, res);
      // Both reads miss, so there is no owner to resolve and the elevation is stripped.
      expect(userApiKeyRepository.findByOrganizationIdsAndId).toHaveBeenCalled();
      expect(getUserEntitlements).not.toHaveBeenCalled();
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: false } }),
        expect.anything()
      );
    });

    it('forwards an omitted branding as undefined (stored hideBranding never cleared)', async () => {
      const { req, res } = patch('key-1', { agentId: 'agent-2' });
      await mockRefs.patchHandler!(req, res);
      expect(userApiKeyRepository.findByUserIdAndId).not.toHaveBeenCalled();
      expect(getUserEntitlements).not.toHaveBeenCalled();
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: undefined }),
        expect.anything()
      );
    });

    it('never resolves the owner for branding without a hideBranding elevation', async () => {
      const { req, res } = patch('key-1', { branding: { primaryColor: '#336699' } });
      await mockRefs.patchHandler!(req, res);
      expect(userApiKeyRepository.findByUserIdAndId).not.toHaveBeenCalled();
      expect(getUserEntitlements).not.toHaveBeenCalled();
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { primaryColor: '#336699' } }),
        expect.anything()
      );
    });

    // A stored hideBranding:true must survive an unrelated branding edit - the
    // client echoes the stored flag, and the gate treats that echo as not-an-
    // elevation rather than clobbering white-label the org already earned.
    it('preserves a stored hideBranding:true when an unentitled owner edits an unrelated branding field (echo)', async () => {
      userApiKeyRepository.findByUserIdAndId.mockResolvedValue({ userId: OWNER, branding: { hideBranding: true } });
      const { req, res } = patch('key-1', { branding: { primaryColor: '#0a7f3f', hideBranding: true } });
      await mockRefs.patchHandler!(req, res);
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { primaryColor: '#0a7f3f', hideBranding: true } }),
        expect.anything()
      );
      // An echo is not an elevation, so owner resolution is not even needed.
      expect(getUserEntitlements).not.toHaveBeenCalled();
    });

    it('still strips a genuine elevation (stored not true) for an unentitled owner', async () => {
      userApiKeyRepository.findByUserIdAndId.mockResolvedValue({ userId: OWNER, branding: { hideBranding: false } });
      const { req, res } = patch('key-1', { branding: { hideBranding: true } });
      await mockRefs.patchHandler!(req, res);
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ branding: { hideBranding: false } }),
        expect.anything()
      );
    });

    // #909: an org admin (not the minter) editing a teammate's org key resolves
    // the elevation via the org-admin fallback read. If that read is NOT widened,
    // the minter miss leaves `existing` null and the elevation is stripped - so
    // asserting it is PRESERVED (for an entitled org owner) is the mutation lens.
    it('preserves hideBranding for an org admin editing a teammate org key whose org owner is entitled', async () => {
      userApiKeyRepository.findByUserIdAndId.mockResolvedValue(null); // caller did not mint it
      organizationRepository.findIdsAdministeredBy.mockResolvedValue(['org-1']);
      userApiKeyRepository.findByOrganizationIdsAndId.mockResolvedValue({
        userId: 'minter',
        billingOwnerType: CreditHolderType.Organization,
        organizationId: 'org-1',
        branding: undefined,
      });
      organizationRepository.findById.mockResolvedValue({ userId: 'org-owner' });
      userRepository.findById.mockImplementation(async (id: string) => ({ id }));
      getUserEntitlements.mockImplementation(async (owner: any) =>
        owner?.id === 'org-owner' ? ['embed:whitelabel'] : []
      );
      const { req, res } = patch('key-1', { branding: { hideBranding: true } });
      (req as any).user = { id: 'admin-user', isAdmin: false };
      await mockRefs.patchHandler!(req, res);
      expect(userApiKeyRepository.findByOrganizationIdsAndId).toHaveBeenCalledWith(['org-1'], 'key-1');
      expect(organizationRepository.findById).toHaveBeenCalledWith('org-1');
      expect(updateEmbedKey).toHaveBeenCalledWith(
        'admin-user',
        expect.objectContaining({ branding: { hideBranding: true } }),
        expect.anything()
      );
    });
  });

  // The route must thread the organizations adapter into the service so the
  // service's own org-admin resolution has its dependency (F3). A missing adapter
  // would TypeError the service on a minter miss.
  it('threads the organizations adapter into updateEmbedKey', async () => {
    const { req, res } = patch('key-1', { agentId: 'agent-2' });
    await mockRefs.patchHandler!(req, res);
    expect(updateEmbedKey).toHaveBeenCalledWith(
      'u1',
      expect.anything(),
      expect.objectContaining({ db: expect.objectContaining({ organizations: organizationRepository }) })
    );
  });
});

/**
 * The analytics write happens after the key change has committed, so it goes
 * through the best-effort wrapper with the request logger attached: a failed
 * counter write gets recorded, not turned into a 5xx the client will retry.
 */
describe('PATCH /api/user-api-keys/[id] - analytics is best effort', () => {
  it('logs the update through logEventSafe with the request logger', async () => {
    const { req, res } = patch('key-1', { agentId: 'agent-2' });
    await mockRefs.patchHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(logEventSafe).toHaveBeenCalledWith(expect.anything(), expect.anything(), req.logger);
  });
});

describe('PATCH /api/user-api-keys/[id] - data sources', () => {
  const stored = { id: 'key-1', userId: 'u1', organizationId: 'org-1', scopes: ['embed:chat'] };

  beforeEach(() => {
    updateEmbedKey.mockClear();
    logEventSafe.mockClear();
    validateEmbedDataSources.mockReset().mockResolvedValue(undefined);
    userApiKeyRepository.findByUserIdAndId.mockResolvedValue(stored);
  });

  it('checks the list against the stored key, forwards it, and logs the field', async () => {
    const { req, res } = patch('key-1', { dataSources: ['c1'] });
    await mockRefs.patchHandler!(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(validateEmbedDataSources).toHaveBeenCalledWith({
      callerId: 'u1',
      apiKey: expect.objectContaining({ userId: 'u1', organizationId: 'org-1' }),
      ids: ['c1'],
    });
    expect(updateEmbedKey).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ dataSources: ['c1'] }),
      expect.anything()
    );
    expect(logEventSafe).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ updatedFields: ['dataSources'] }) }),
      expect.anything(),
      expect.anything()
    );
  });

  it('a refused list never reaches the service', async () => {
    validateEmbedDataSources.mockRejectedValue(new Error("Only the key's creator can choose its data sources"));
    const { req, res } = patch('key-1', { dataSources: ['c1'] });
    await expect(mockRefs.patchHandler!(req, res)).rejects.toThrow(/creator/);
    expect(updateEmbedKey).not.toHaveBeenCalled();
  });

  it('clearing the list skips the checks', async () => {
    const { req, res } = patch('key-1', { dataSources: [] });
    await mockRefs.patchHandler!(req, res);
    expect(validateEmbedDataSources).not.toHaveBeenCalled();
    expect(updateEmbedKey).toHaveBeenCalledWith('u1', expect.objectContaining({ dataSources: [] }), expect.anything());
  });
});
