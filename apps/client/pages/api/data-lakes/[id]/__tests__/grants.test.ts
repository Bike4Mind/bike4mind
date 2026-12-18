import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  assertLakeAccessWithGrantsById: vi.fn(),
  grantLakeAccess: vi.fn(),
  revokeLakeAccess: vi.fn(),
  toAccessContext: vi.fn(async () => ({ userId: 'u1', isAdmin: false, administeredOrgIds: [] })),
  sendOfferEmail: vi.fn(async () => undefined),
  isFeatureEnabled: vi.fn(async () => true),
  inTransaction: [] as string[],
}));

// baseApi mock: callable chain routed by req.method (same shape as the sibling endpoint tests).
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'POST']?.(req, res), {
      use: () => chain,
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
      delete: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.DELETE = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: () => () => {},
  isFeatureEnabled: h.isFeatureEnabled,
}));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({ spaceRepository: { findLiveById: vi.fn() } }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    assertLakeAccessWithGrantsById: h.assertLakeAccessWithGrantsById,
    grantLakeAccess: h.grantLakeAccess,
    revokeLakeAccess: h.revokeLakeAccess,
  },
}));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async (fn: () => unknown) => {
    h.inTransaction.push('enter');
    try {
      return await fn();
    } finally {
      h.inTransaction.push('exit');
    }
  },
  dataLakeRepository: {},
  // The config-audit repos this route wires (see lakeConfigAuditDb). Stubbed rather than omitted
  // because the mock replaces the whole module: a missing export is an import-time failure.
  lakeConfigChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  adminSettingsRepository: {
    findBySettingNames: vi.fn().mockResolvedValue([]),
    findAll: vi.fn().mockResolvedValue([]),
  },
  dataLakeAccessGrantRepository: {},
  userRepository: { findById: vi.fn(async (id: string) => ({ id, email: `${id}@example.com` })) },
  organizationRepository: {},
  dataLakeGrantOfferRepository: {},
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    lakeConfigChangeEventRepository: root.lakeConfigChangeEventRepository,
  };
});
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@server/utils/dataLakeGrantOfferNotifier', () => ({ sendLakeGrantOfferEmail: h.sendOfferEmail }));

import handler from '../grants';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const call = (r: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(r, res);

// The gate's own return value, forwarded WHOLE to the service: the resolved document (not the raw
// value from the query) and the active grants the gate read to make its own decision.
const LAKE = { id: 'lake-oid-1', slug: 'my-lake' };
const GRANTS = [{ principalType: 'user', principalId: 'u9', role: 'curator' }];

describe('/api/data-lakes/[id]/grants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.inTransaction.length = 0;
    h.toAccessContext.mockResolvedValue({ userId: 'u1', isAdmin: false, administeredOrgIds: [] });
    h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: LAKE, grants: GRANTS });
    h.grantLakeAccess.mockResolvedValue({ principalType: 'user', principalId: 'u2', role: 'reader' });
    h.revokeLakeAccess.mockResolvedValue({ revoked: true });
    h.isFeatureEnabled.mockResolvedValue(true);
  });

  it('grants against the RESOLVED lake, trimming the principal, and wires the audit repos', async () => {
    // The service must get the resolved lake, not the raw query value - and the grants the gate already read, so its manage gate does not re-read them.
    const { res, json } = makeRes();
    await call(
      {
        method: 'POST',
        query: { id: 'my-lake' },
        // Trimmed at the boundary: this string is half of a grant's natural key, so a padded
        // variant would address a second row for the same principal that no read could match.
        body: { principalType: 'organization', principalId: ' org1 ', role: 'reader' },
      },
      res
    );

    expect(h.grantLakeAccess).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', isAdmin: false }),
      LAKE,
      GRANTS,
      expect.objectContaining({ principalType: 'organization', principalId: 'org1', role: 'reader' }),
      // Not expect.anything(): the audit repos ride one shared helper, and a route that dropped
      // `adminSettings` would still compile while quietly pinning every event to the floor default.
      expect.objectContaining({
        db: expect.objectContaining({ lakeConfigChangeEvents: expect.anything(), adminSettings: expect.anything() }),
      })
    );
    expect(json).toHaveBeenCalledWith({ data: { principalType: 'user', principalId: 'u2', role: 'reader' } });
  });

  it('passes the Spaces repository for a space principal only while EnableSpaces is on', async () => {
    const body = { principalType: 'space', principalId: 's1', role: 'reader' };

    await call({ method: 'POST', query: { id: 'lake1' }, body }, makeRes().res);
    expect(h.isFeatureEnabled).toHaveBeenCalledWith('EnableSpaces');
    expect(h.grantLakeAccess).toHaveBeenLastCalledWith(
      expect.anything(),
      LAKE,
      GRANTS,
      expect.objectContaining({ principalType: 'space', principalId: 's1' }),
      expect.objectContaining({ db: expect.objectContaining({ spaces: expect.anything() }) })
    );

    h.isFeatureEnabled.mockResolvedValue(false);
    await call({ method: 'POST', query: { id: 'lake1' }, body }, makeRes().res);
    const db = h.grantLakeAccess.mock.lastCall![4].db;
    expect(db).not.toHaveProperty('spaces');
  });

  it('emails the recipient after commit when the grant became an offer, and not otherwise', async () => {
    const body = { principalType: 'user', principalEmail: 'a@b.co', role: 'reader' };
    await call({ method: 'POST', query: { id: 'lake1' }, body }, makeRes().res);
    expect(h.sendOfferEmail).not.toHaveBeenCalled();

    const expiresAt = new Date('2027-01-01T00:00:00Z');
    h.grantLakeAccess.mockResolvedValueOnce({
      principalType: 'user',
      principalId: 'u2',
      role: 'reader',
      pendingOffer: { id: 'offer1', expiresAt },
    });
    await call({ method: 'POST', query: { id: 'lake1' }, body, user: { id: 'u1', name: 'Olive' } }, makeRes().res);
    expect(h.sendOfferEmail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'offered', toUserId: 'u2', role: 'reader', expiresAt, counterpartName: 'Olive' }),
      expect.anything()
    );
  });

  it('coerces an expiry and accepts an email-named principal', async () => {
    const { res } = makeRes();
    await call(
      {
        method: 'POST',
        query: { id: 'lake1' },
        body: { principalType: 'user', principalEmail: 'a@b.co', role: 'reader', expiresAt: '2027-01-01T00:00:00Z' },
      },
      res
    );
    expect(h.grantLakeAccess).toHaveBeenCalledWith(
      expect.anything(),
      LAKE,
      GRANTS,
      expect.objectContaining({ principalEmail: 'a@b.co', expiresAt: new Date('2027-01-01T00:00:00Z') }),
      expect.anything()
    );
  });

  it.each([
    ['POST', { id: 'lake1' }, { principalType: 'user', principalEmail: 'a@b.co', role: 'reader' }, h.grantLakeAccess],
    ['DELETE', { id: 'lake1', principalType: 'user', principalId: 'u2' }, undefined, h.revokeLakeAccess],
  ] as const)('%s runs the gate and the door inside ONE transaction', async (method, query, body, door) => {
    // The gate inside the callback is what lets a retry after a concurrent revoke re-read the grants.
    h.assertLakeAccessWithGrantsById.mockImplementation(async () => {
      h.inTransaction.push('gate');
      return { lake: LAKE, grants: GRANTS };
    });
    door.mockImplementation(async () => {
      h.inTransaction.push('door');
      return {};
    });
    const { res } = makeRes();
    await call({ method, query, body }, res);

    expect(h.inTransaction).toEqual(['enter', 'gate', 'door', 'exit']);
    // The lake-doc stamp that makes the collision happen needs the lake repo wired.
    expect(door).toHaveBeenCalledWith(
      expect.anything(),
      LAKE,
      GRANTS,
      expect.anything(),
      expect.objectContaining({ db: expect.objectContaining({ dataLakes: expect.anything() }) })
    );
  });

  it('rejects a body naming neither a role nor a known principal type, before the service', async () => {
    const { res } = makeRes();
    await expect(
      call({ method: 'POST', query: { id: 'lake1' }, body: { principalType: 'group' } }, res)
    ).rejects.toThrow();
    expect(h.grantLakeAccess).not.toHaveBeenCalled();
  });

  it('revokes from the query pair, and wires the audit repos', async () => {
    const { res, json } = makeRes();
    await call({ method: 'DELETE', query: { id: 'my-lake', principalType: 'user', principalId: 'u2' } }, res);

    expect(h.revokeLakeAccess).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1' }),
      LAKE,
      GRANTS,
      { principalType: 'user', principalId: 'u2' },
      // Pinned on THIS door too, not just the grant one: revoking is the single most audit-relevant
      // write on a lake, and dropping the shared helper here compiles and leaves every other suite
      // green while the event goes unrecorded. Service-level tests cannot see route wiring.
      expect.objectContaining({
        db: expect.objectContaining({ lakeConfigChangeEvents: expect.anything(), adminSettings: expect.anything() }),
      })
    );
    expect(json).toHaveBeenCalledWith({ data: { revoked: true } });
  });

  it('narrows a repeated query param rather than passing an array through', async () => {
    const { res } = makeRes();
    await call(
      { method: 'DELETE', query: { id: 'lake1', principalType: ['user', 'user'], principalId: [' u2 '] } },
      res
    );
    expect(h.revokeLakeAccess).toHaveBeenCalledWith(
      expect.anything(),
      LAKE,
      GRANTS,
      { principalType: 'user', principalId: 'u2' },
      expect.anything()
    );
  });

  /**
   * API-key attribution, asserted at the ROUTE because that is the only place it exists: the actor
   * is built here and `lakeConfigAuditPrincipal` is not mocked, so this exercises the real helper.
   *
   * Silent failure mode: delete the `auditPrincipal` line from either handler and every other suite
   * stays green while key-driven ACCESS changes - the most audit-relevant write on a lake - are
   * recorded as the owning human's own edit, permanently, in append-only rows.
   */
  it.each([
    {
      door: 'POST',
      req: {
        method: 'POST',
        query: { id: 'lake1' },
        body: { principalType: 'user', principalEmail: 'a@b.co', role: 'reader' },
      },
      service: () => h.grantLakeAccess,
    },
    {
      door: 'DELETE',
      req: { method: 'DELETE', query: { id: 'lake1', principalType: 'user', principalId: 'u2' } },
      service: () => h.revokeLakeAccess,
    },
  ])('$door attaches the KEY as the audit principal for an API-key caller', async ({ req, service }) => {
    const { res } = makeRes();
    await call({ ...req, user: { id: 'u1' }, apiKeyInfo: { keyId: 'key-abc' } }, res);
    expect(service()).toHaveBeenCalledWith(
      expect.objectContaining({
        auditPrincipal: { principalKind: 'apiKey', principalId: 'key-abc', onBehalfOfUserId: 'u1' },
      }),
      LAKE,
      GRANTS,
      expect.anything(),
      expect.anything()
    );
  });

  it('attaches NO audit principal for a session write, leaving the service derivation alone', async () => {
    const { res } = makeRes();
    await call(
      {
        method: 'POST',
        query: { id: 'lake1' },
        body: { principalType: 'user', principalEmail: 'a@b.co', role: 'reader' },
        user: { id: 'u1' },
        apiKeyInfo: undefined,
      },
      res
    );
    const actor = h.grantLakeAccess.mock.calls[0][0] as { auditPrincipal?: unknown };
    expect(actor.auditPrincipal).toBeUndefined();
  });

  it('does not reach the service when the caller cannot see the lake', async () => {
    // The gate denies with a not-found-style error, so existence is never disclosed.
    h.assertLakeAccessWithGrantsById.mockRejectedValue(new Error('Data lake not found'));
    const { res } = makeRes();
    await expect(
      call(
        {
          method: 'POST',
          query: { id: 'lake1' },
          body: { principalType: 'user', principalEmail: 'a@b.co', role: 'reader' },
        },
        res
      )
    ).rejects.toThrow(/not found/i);
    expect(h.grantLakeAccess).not.toHaveBeenCalled();
  });
});
