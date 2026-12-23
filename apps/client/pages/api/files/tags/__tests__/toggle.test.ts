import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  assertCanWriteDataLakeTags: vi.fn(),
  toggleTags: vi.fn(),
  baseApiOptions: undefined as unknown,
  tx: [] as string[],
}));

// baseApi mock: callable chain routed by req.method (same shape as the data-lake route tests).
// Captures the options for the scope-gate test below.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.baseApiOptions = options;
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'POST']?.(req, res), {
      use: () => chain,
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: (req: unknown, res: unknown) => unknown) => fn,
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return {
    dataLakeService: {
      assertCanWriteDataLakeTags: h.assertCanWriteDataLakeTags,
      // Real implementation: a pure prefix filter, and the scope-gate branch under test needs it
      // to actually recognize a `datalake:*` tag rather than a blanket mock.
      extractDataLakeMetaTags: actual.dataLakeService.extractDataLakeMetaTags,
    },
    fabFilesService: { toggleTags: h.toggleTags },
  };
});
vi.mock('@bike4mind/database', () => ({
  memoryLedgerRepository: { markSourceShredded: vi.fn().mockResolvedValue(0) },
  withTransaction: async (fn: () => unknown) => {
    h.tx.push('enter');
    try {
      return await fn();
    } finally {
      h.tx.push('exit');
    }
  },
  // The config-audit repos the code under test now wires (see lakeConfigAuditDb). Stubbed
  // rather than omitted because this mock REPLACES the whole module: a missing export is an
  // import-time failure, not a silent undefined.
  lakeConfigChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  lakeMembershipChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  dataLakeRepository: { name: 'dataLakes', findByDatalakeTags: vi.fn().mockResolvedValue([]) },
  dataLakeAccessGrantRepository: {
    listByLake: vi.fn().mockResolvedValue([]),
    listActiveByLakes: vi.fn().mockResolvedValue([]),
    listByPrincipal: vi.fn().mockResolvedValue([]),
    findGrant: vi.fn().mockResolvedValue(null),
    upsertGrant: vi.fn().mockResolvedValue({}),
    removeGrant: vi.fn().mockResolvedValue(true),
    removeAllForLake: vi.fn().mockResolvedValue(0),
  },
  fabFileRepository: { name: 'fabFiles', setOwnerOrganizationIfUnchanged: vi.fn().mockResolvedValue(true) },
  fileTagRepository: { name: 'fileTags' },
  userRepository: {
    name: 'users',
    findById: vi.fn().mockResolvedValue(null),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  organizationRepository: {
    findById: vi.fn().mockResolvedValue(null),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  // Backing stores for the admission contract's enforcement lever (#1680), which the service
  // resolves at the join branch.
  adminSettingsRepository: { name: 'adminSettings' },
  scopedSettingsRepository: { name: 'scopedSettings' },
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
vi.mock('@bike4mind/database/models/ai/LakeMembershipChangeEventModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    lakeMembershipChangeEventRepository: root.lakeMembershipChangeEventRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/MemoryLedgerEventModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    memoryLedgerRepository: root.memoryLedgerRepository,
  };
});

// The route resolves its actor via toAccessContext so the gate sees `administeredOrgIds`; stub it
// so the real one's entitlement + org-admin Mongo reads stay out of this unit test. The behavioural
// coverage of the org-admin rung reaching the gate lives in toggle.lakeAuthz.test.ts.
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: vi.fn(async (req: { user: { id: string; isAdmin?: boolean } }) => ({
    userId: req.user.id,
    isAdmin: !!req.user.isAdmin,
    userTags: [],
    organizationIds: [],
    entitlementKeys: [],
    administeredOrgIds: [],
  })),
}));

import { MCP_KEY_LAKE_JOIN_REFUSED } from '@server/dataLakes/mcpKeyLakeJoin';
import handler from '../toggle';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const req = (
  body: unknown,
  user: Record<string, unknown> = { id: 'u1', isAdmin: false },
  apiKeyInfo?: { keyId: string; scopes?: string[]; exposureCeiling?: string }
) => ({ method: 'POST', body, user, apiKeyInfo }) as never;
const call = (r: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(r, res);

describe('POST /api/files/tags/toggle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.tx.length = 0;
    h.assertCanWriteDataLakeTags.mockResolvedValue(undefined);
    h.toggleTags.mockResolvedValue([{ id: 'f1' }]);
  });

  it('runs the toggle inside a transaction, so a failed owner move rolls back its tag write', async () => {
    h.toggleTags.mockImplementation(async () => {
      h.tx.push('toggle');
      return [{ id: 'f1' }];
    });
    const { res } = makeRes();

    await call(req({ ids: ['f1'], tags: ['datalake:lake'] }), res);

    expect(h.tx).toEqual(['enter', 'toggle', 'exit']);
  });

  it('gives the service the data-lake repository so lake toggles reach the membership path', async () => {
    const { res, json } = makeRes();

    await call(req({ ids: ['f1'], tags: ['datalake:lake'] }), res);

    // Without this adapter the service cannot resolve a meta-tag to its lake, and the toggle
    // falls back to writing the tag as if it were an ordinary one.
    expect(h.toggleTags).toHaveBeenCalledWith(
      'u1',
      { ids: ['f1'], tags: ['datalake:lake'] },
      expect.objectContaining({
        // Named explicitly rather than expect.anything(): a toggle can flip a draft lake active,
        // so dropping either audit adapter here would leave that transition unrecorded and still
        // compile - `adminSettings` is optional, and the event repo degrades to writing nothing.
        db: expect.objectContaining({
          lakeConfigChangeEvents: expect.anything(),
          // Same reasoning for the membership trail: a toggle joins and leaves lakes, and the
          // service records nothing at all when this adapter is absent.
          lakeMembershipChangeEvents: expect.anything(),
          adminSettings: expect.anything(),
        }),
      })
    );
    expect(h.toggleTags.mock.calls[0][2].db.dataLakes).toEqual({
      name: 'dataLakes',
      findByDatalakeTags: expect.any(Function),
    });
    expect(json).toHaveBeenCalledWith([{ id: 'f1' }]);
  });

  it('gives the service the settings stores the admission contract resolves its lever from', async () => {
    const { res } = makeRes();

    await call(req({ ids: ['f1'], tags: ['datalake:lake'] }), res);

    // Without these the join branch cannot read EnforceLakeAdmission, and the contract silently
    // degrades to report-only no matter what an operator set - the no-op lever #1658 forbids.
    expect(h.toggleTags.mock.calls[0][2].db.adminSettings).toEqual({ name: 'adminSettings' });
    expect(h.toggleTags.mock.calls[0][2].db.scopedSettings).toEqual({ name: 'scopedSettings' });
  });

  it('names no admission members, so a lake tag being toggled OFF is never refused by the contract', async () => {
    const { res } = makeRes();

    await call(req({ ids: ['f1'], tags: ['datalake:lake'] }), res);

    // This route sees a tag payload, not a direction. Passing members here would make the gate
    // grade a REMOVAL against the lake it is leaving; the real check runs at toggleTags' join branch.
    expect(h.assertCanWriteDataLakeTags.mock.calls[0][2].members).toBeUndefined();
  });

  it('rejects an unauthenticated caller before any write', async () => {
    const { res } = makeRes();

    await expect(call(req({ ids: ['f1'], tags: ['x'] }, { id: undefined }), res)).rejects.toThrow(/unauthorized/i);
    expect(h.toggleTags).not.toHaveBeenCalled();
  });

  it('does not toggle anything when the lake write gate denies a meta-tag', async () => {
    h.assertCanWriteDataLakeTags.mockRejectedValue(new Error("Only the creator can change this data lake's files"));
    const { res } = makeRes();

    await expect(call(req({ ids: ['f1'], tags: ['datalake:someone-elses'] }), res)).rejects.toThrow(
      /only the creator/i
    );
    expect(h.toggleTags).not.toHaveBeenCalled();
  });

  it('refuses an MCP key before the lake gate or any toggle', async () => {
    const { res } = makeRes();
    const mcpKey = { keyId: 'k', scopes: ['files:write', 'datalake:write'], exposureCeiling: 'private' };

    await expect(
      call(req({ ids: ['f1'], tags: ['acme:legal'] }, { id: 'u1', isAdmin: false }, mcpKey), res)
    ).rejects.toMatchObject({ statusCode: 403, message: MCP_KEY_LAKE_JOIN_REFUSED });
    expect(h.assertCanWriteDataLakeTags).not.toHaveBeenCalled();
    expect(h.toggleTags).not.toHaveBeenCalled();
  });

  it('takes the actor from the session, never from the request body', async () => {
    const { res } = makeRes();

    await call(req({ ids: ['f1'], tags: ['datalake:lake'], userId: 'attacker', isAdmin: true }), res);

    expect(h.assertCanWriteDataLakeTags).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', isAdmin: false }),
      ['datalake:lake'],
      expect.anything()
    );
    expect(h.toggleTags.mock.calls[0][0]).toBe('u1');
  });

  // #1964: this is the door #1917 wired the other four config-write routes through but not this
  // one, so a key-driven toggle that auto-activates a draft lake recorded the human instead of the
  // key. A service-level test alone cannot catch a route that never resolves the principal at
  // all - see toggleTags.test.ts's "auto-activate audit principal (#1964)" for the service-side
  // half of this regression.
  it('resolves the caller as the auditPrincipal for a key-authenticated toggle', async () => {
    const { res } = makeRes();

    // A real API key always carries scopes; this test is about auditPrincipal resolution, not the
    // scope gate itself, so it holds the write scope the tag toggle requires.
    await call(
      req(
        { ids: ['f1'], tags: ['datalake:lake'] },
        { id: 'u1', isAdmin: false },
        { keyId: 'key-abc', scopes: ['datalake:write'] }
      ),
      res
    );

    expect(h.toggleTags.mock.calls[0][2].auditPrincipal).toEqual({
      principalKind: 'apiKey',
      principalId: 'key-abc',
      onBehalfOfUserId: 'u1',
    });
  });

  it('passes no auditPrincipal for an ordinary session toggle', async () => {
    const { res } = makeRes();

    await call(req({ ids: ['f1'], tags: ['datalake:lake'] }), res);

    expect(h.toggleTags.mock.calls[0][2].auditPrincipal).toBeUndefined();
  });

  it('survives a malformed tags payload rather than throwing on the gate', async () => {
    const { res } = makeRes();

    await call(req({ ids: ['f1'], tags: 'not-an-array' }), res);

    expect(h.assertCanWriteDataLakeTags).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', isAdmin: false }),
      [],
      expect.anything()
    );
  });

  it('refuses an API key without datalake:write when the payload names a lake meta-tag', async () => {
    const { res } = makeRes();

    await expect(
      call(
        {
          method: 'POST',
          body: { ids: ['f1'], tags: ['datalake:lake'] },
          user: { id: 'u1' },
          apiKeyInfo: { scopes: [] },
        },
        res
      )
    ).rejects.toThrow(/datalake:write/);
    expect(h.toggleTags).not.toHaveBeenCalled();
  });

  it('lets an API key holding datalake:write toggle a lake meta-tag', async () => {
    const { res, json } = makeRes();

    await call(
      {
        method: 'POST',
        body: { ids: ['f1'], tags: ['datalake:lake'] },
        user: { id: 'u1' },
        apiKeyInfo: { scopes: ['datalake:write'] },
      },
      res
    );

    expect(json).toHaveBeenCalledWith([{ id: 'f1' }]);
  });

  it('lets an API key with no data-lake scope toggle a plain, non-lake tag', async () => {
    const { res, json } = makeRes();

    await call(
      { method: 'POST', body: { ids: ['f1'], tags: ['color:red'] }, user: { id: 'u1' }, apiKeyInfo: { scopes: [] } },
      res
    );

    expect(json).toHaveBeenCalledWith([{ id: 'f1' }]);
  });

  it('requires files:write at the baseApi route gate', () => {
    expect(h.baseApiOptions).toEqual({ requiredScopes: ['files:write'] });
  });
});
