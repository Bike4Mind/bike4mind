import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Route-layer coverage for PUT/DELETE /api/files/tags/[id]. The service decides HOW to keep a
 * tag rename or delete in step with the names stored on files; the route decides WHETHER it can
 * at all, by putting a fabFiles repository in scope. That was the actual defect - the service had
 * no fabFiles adapter to reach, so no service-level test could have caught it.
 */

const h = vi.hoisted(() => ({
  update: vi.fn().mockResolvedValue({ id: 't1' }),
  remove: vi.fn().mockResolvedValue({ id: 't1', name: 'invoices', filesUpdated: 2 }),
  assertDataLakeWriteScope: vi.fn(),
  baseApiOptions: undefined as unknown,
}));

// baseApi mock: callable chain routed by req.method (same shape as the sibling toggle test).
// Captures the options for the scope-gate test below.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.baseApiOptions = options;
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'PUT']?.(req, res), {
      use: () => chain,
      put: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.PUT = fns[fns.length - 1]), chain),
      delete: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.DELETE = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: (req: unknown, res: unknown) => unknown) => fn,
}));
vi.mock('@bike4mind/services', () => ({
  tagService: { update: h.update, remove: h.remove },
}));
vi.mock('@bike4mind/database', () => ({
  memoryLedgerRepository: { markSourceShredded: vi.fn().mockResolvedValue(0) },
  fabFileRepository: { __repo: 'fabFiles' },
  fileTagRepository: { __repo: 'fileTags' },
  dataLakeRepository: { __repo: 'dataLakes' },
  dataLakeAccessGrantRepository: { __repo: 'dataLakeAccessGrants' },
  userRepository: { __repo: 'users' },
  // The config-audit repos this route now wires (see lakeConfigAuditDb). Stubbed rather than
  // omitted because this mock REPLACES the whole module: an unlisted export is an import-time
  // failure, not a silent undefined, and the file reports zero tests rather than a failed one.
  lakeConfigChangeEventRepository: { __repo: 'lakeConfigChangeEvents' },
  lakeMembershipChangeEventRepository: { __repo: 'lakeMembershipChangeEvents' },
  adminSettingsRepository: { __repo: 'adminSettings' },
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
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: vi.fn(async () => ({ userId: 'user-1', administeredOrgIds: [] })),
}));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeScopes', () => ({
  assertDataLakeWriteScope: h.assertDataLakeWriteScope,
}));

import { MCP_KEY_LAKE_JOIN_REFUSED } from '@server/dataLakes/mcpKeyLakeJoin';
import handler from '../[id]';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const call = (r: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(r, res);

describe('PUT /api/files/tags/[id]', () => {
  beforeEach(() => vi.clearAllMocks());

  it('puts a fabFiles repository in scope so a rename can retag the files', async () => {
    const { res } = makeRes();

    await call({ method: 'PUT', query: { id: 't1' }, body: { id: 't1', name: 'receipts' }, user: { id: 'u1' } }, res);

    const [, , adapters] = h.update.mock.calls[0];
    expect(adapters.db.fabFiles).toEqual({ __repo: 'fabFiles' });
    expect(adapters.db.tags).toEqual({ __repo: 'fileTags' });
    expect(adapters.db.dataLakes).toEqual({ __repo: 'dataLakes' });
    expect(adapters.db.users).toEqual({ __repo: 'users' });
    // Both config-audit repos, asserted by identity: a rename can flip a draft lake to active, and
    // both reach recomputeLakeStats through this single `db` literal. They are OPTIONAL on the
    // service, so a route that stopped spreading lakeConfigAuditDb would still compile and record
    // nothing at all, with no other assertion here going red.
    expect(adapters.db.lakeConfigChangeEvents).toEqual({ __repo: 'lakeConfigChangeEvents' });
    // Without this the bulk prefix-arm join/leave this door drives would leave no membership trail.
    expect(adapters.db.lakeMembershipChangeEvents).toEqual({ __repo: 'lakeMembershipChangeEvents' });
    expect(adapters.db.adminSettings).toEqual({ __repo: 'adminSettings' });
  });

  it('acts as the authenticated user, never a userId supplied in the body', async () => {
    const { res } = makeRes();

    await call(
      {
        method: 'PUT',
        query: { id: 't1' },
        body: { id: 't1', name: 'receipts', userId: 'someone-else' },
        user: { id: 'u1' },
      },
      res
    );

    const [actorId] = h.update.mock.calls[0];
    expect(actorId).toBe('u1');
  });

  it('takes the tag id from the URL, not the body', async () => {
    const { res } = makeRes();

    await call(
      { method: 'PUT', query: { id: 'from-url' }, body: { id: 'from-body', name: 'receipts' }, user: { id: 'u1' } },
      res
    );

    // Whole-object, not just `id`: this also pins that the body's id survives under no other key,
    // and that the route no longer tacks on a `type` the service only strips again.
    const [, params] = h.update.mock.calls[0];
    expect(params).toEqual({ id: 'from-url', name: 'receipts' });
  });

  // Sibling of #1964: a prefix-arm rename can flip a draft lake to active, and this route accepts
  // a `b4m_live_` key, so without the principal that row named the human it acts for. The service
  // treats `auditPrincipal` as optional, so dropping the route's line would still compile and
  // silently misattribute, with no other assertion here going red.
  it('resolves the caller as the auditPrincipal for a key-authenticated rename', async () => {
    const { res } = makeRes();

    await call(
      {
        method: 'PUT',
        query: { id: 't1' },
        body: { id: 't1', name: 'receipts' },
        user: { id: 'u1' },
        apiKeyInfo: { keyId: 'key-abc' },
      },
      res
    );

    expect(h.update.mock.calls[0][2].auditPrincipal).toEqual({
      principalKind: 'apiKey',
      principalId: 'key-abc',
      onBehalfOfUserId: 'u1',
    });
  });

  it('refuses an MCP key a rename before the service, and still lets it delete', async () => {
    const apiKeyInfo = { keyId: 'k', exposureCeiling: 'private' };

    await expect(
      call(
        { method: 'PUT', query: { id: 't1' }, body: { id: 't1', name: 'acme:legal' }, user: { id: 'u1' }, apiKeyInfo },
        makeRes().res
      )
    ).rejects.toMatchObject({ statusCode: 403, message: MCP_KEY_LAKE_JOIN_REFUSED });
    expect(h.update).not.toHaveBeenCalled();

    await call({ method: 'DELETE', query: { id: 't1' }, user: { id: 'u1' }, apiKeyInfo }, makeRes().res);
    expect(h.remove).toHaveBeenCalled();
  });

  it('passes no auditPrincipal for an ordinary session rename', async () => {
    const { res } = makeRes();

    await call({ method: 'PUT', query: { id: 't1' }, body: { id: 't1', name: 'receipts' }, user: { id: 'u1' } }, res);

    expect(h.update.mock.calls[0][2].auditPrincipal).toBeUndefined();
  });

  it('rejects an unauthenticated request before reaching the service', async () => {
    const { res } = makeRes();

    await expect(call({ method: 'PUT', query: { id: 't1' }, body: {}, user: {} }, res)).rejects.toThrow('Unauthorized');
    expect(h.update).not.toHaveBeenCalled();
  });

  it('rejects a missing or repeated id in the URL rather than passing it on', async () => {
    const { res } = makeRes();

    for (const query of [{}, { id: '' }, { id: ['a', 'b'] }]) {
      await expect(call({ method: 'PUT', query, body: { id: 'from-body' }, user: { id: 'u1' } }, res)).rejects.toThrow(
        'The URL must carry exactly one tag id'
      );
    }
    expect(h.update).not.toHaveBeenCalled();
  });

  // A rename can walk a file into or out of a lake via its fileTagPrefix content-tag arm, with no
  // meta-tag in the payload for the route to see - tagService is the only side that can detect it,
  // hence the callback rather than a route-level assert (see dataLakeScopes.ts).
  it('threads an assertWriteScope callback that gates the API key when tagService detects a prefix-arm match', async () => {
    const { res } = makeRes();

    await call({ method: 'PUT', query: { id: 't1' }, body: { id: 't1', name: 'receipts' }, user: { id: 'u1' } }, res);

    const [, , adapters] = h.update.mock.calls[0];
    expect(h.assertDataLakeWriteScope).not.toHaveBeenCalled();
    adapters.assertWriteScope();
    expect(h.assertDataLakeWriteScope).toHaveBeenCalledTimes(1);
  });

  // A failed ledger shred leaves the rename half-applied; the route must not report success for it.
  it('propagates a shred failure from the service', async () => {
    const { res } = makeRes();
    h.update.mockRejectedValueOnce(new Error('memory ledger unavailable'));

    await expect(
      call({ method: 'PUT', query: { id: 't1' }, body: { id: 't1', name: 'receipts' }, user: { id: 'u1' } }, res)
    ).rejects.toThrow('memory ledger unavailable');
  });
});

describe('DELETE /api/files/tags/[id]', () => {
  beforeEach(() => vi.clearAllMocks());

  it('puts a fabFiles repository in scope so the delete can untag the files', async () => {
    const { res } = makeRes();

    await call({ method: 'DELETE', query: { id: 't1' }, user: { id: 'u1' } }, res);

    const [, , adapters] = h.remove.mock.calls[0];
    expect(adapters.db.fabFiles).toEqual({ __repo: 'fabFiles' });
    expect(adapters.db.tags).toEqual({ __repo: 'fileTags' });
    expect(adapters.db.dataLakes).toEqual({ __repo: 'dataLakes' });
    // Same reason as the rename above: a prefix-arm delete can drive an auto-activate, and the
    // audit repos are optional, so dropping them would be silent.
    expect(adapters.db.lakeConfigChangeEvents).toEqual({ __repo: 'lakeConfigChangeEvents' });
    // Without this the bulk prefix-arm join/leave this door drives would leave no membership trail.
    expect(adapters.db.lakeMembershipChangeEvents).toEqual({ __repo: 'lakeMembershipChangeEvents' });
    expect(adapters.db.adminSettings).toEqual({ __repo: 'adminSettings' });
  });

  it('takes the tag id from the query string', async () => {
    const { res } = makeRes();

    await call({ method: 'DELETE', query: { id: 't1' }, user: { id: 'u1' } }, res);

    const [actorId, params] = h.remove.mock.calls[0];
    expect(actorId).toBe('u1');
    expect(params).toMatchObject({ id: 't1' });
  });

  it('rejects an unauthenticated request before reaching the service', async () => {
    const { res } = makeRes();

    await expect(call({ method: 'DELETE', query: { id: 't1' }, user: {} }, res)).rejects.toThrow('Unauthorized');
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('rejects a missing or repeated id in the URL rather than passing it on', async () => {
    const { res } = makeRes();

    for (const query of [{}, { id: '' }, { id: ['a', 'b'] }]) {
      await expect(call({ method: 'DELETE', query, user: { id: 'u1' } }, res)).rejects.toThrow(
        'The URL must carry exactly one tag id'
      );
    }
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('passes only the id on, not the rest of the query string', async () => {
    const { res } = makeRes();

    await call({ method: 'DELETE', query: { id: 't1', userId: 'someone-else' }, user: { id: 'u1' } }, res);

    const [, params] = h.remove.mock.calls[0];
    expect(params).toEqual({ id: 't1' });
  });

  it('resolves the caller as the auditPrincipal for a key-authenticated delete', async () => {
    const { res } = makeRes();

    await call({ method: 'DELETE', query: { id: 't1' }, user: { id: 'u1' }, apiKeyInfo: { keyId: 'key-abc' } }, res);

    expect(h.remove.mock.calls[0][2].auditPrincipal).toEqual({
      principalKind: 'apiKey',
      principalId: 'key-abc',
      onBehalfOfUserId: 'u1',
    });
  });

  it('passes no auditPrincipal for an ordinary session delete', async () => {
    const { res } = makeRes();

    await call({ method: 'DELETE', query: { id: 't1' }, user: { id: 'u1' } }, res);

    expect(h.remove.mock.calls[0][2].auditPrincipal).toBeUndefined();
  });

  // Same reason as the rename above: a delete can walk a file out of a lake via the prefix-arm
  // content-tag signal, invisible to the route.
  it('threads an assertWriteScope callback that gates the API key when tagService detects a prefix-arm match', async () => {
    const { res } = makeRes();

    await call({ method: 'DELETE', query: { id: 't1' }, user: { id: 'u1' } }, res);

    const [, , adapters] = h.remove.mock.calls[0];
    expect(h.assertDataLakeWriteScope).not.toHaveBeenCalled();
    adapters.assertWriteScope();
    expect(h.assertDataLakeWriteScope).toHaveBeenCalledTimes(1);
  });

  // Same reason as the rename above, on the delete path.
  it('propagates a shred failure from the service', async () => {
    const { res } = makeRes();
    h.remove.mockRejectedValueOnce(new Error('memory ledger unavailable'));

    await expect(call({ method: 'DELETE', query: { id: 't1' }, user: { id: 'u1' } }, res)).rejects.toThrow(
      'memory ledger unavailable'
    );
  });
});

describe('/api/files/tags/[id] - scope gate', () => {
  it('requires files:write at the baseApi route gate', () => {
    expect(h.baseApiOptions).toEqual({ requiredScopes: ['files:write'] });
  });
});
