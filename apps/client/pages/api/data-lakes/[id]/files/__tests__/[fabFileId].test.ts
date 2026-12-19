import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  // Order log: 'enter'/'exit' bracket the transaction, other entries are pushed by the stubs inside it.
  tx: [] as string[],
  touchIfStable: vi.fn(),
  assertLakeAccessById: vi.fn(),
  assertLakeAccessWithGrantsById: vi.fn(),
  assertLakeWritable: vi.fn(),
  removeFileFromDataLake: vi.fn(),
  addFileToDataLake: vi.fn(),
  toAccessContext: vi.fn(async () => ({ userId: 'u1', isAdmin: false })),
  gate: vi.fn(),
}));

vi.mock('@server/services/publish/lakeFileConfirmation', () => ({ gateMcpKeyLakeAdd: h.gate }));

// baseApi mock: callable chain routed by req.method (same shape as the lifecycle test).
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: { method?: string }, res: unknown) => routes[req.method ?? 'DELETE']?.(req, res),
      {
        use: () => chain,
        delete: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.DELETE = fns[fns.length - 1]), chain),
        post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    assertLakeAccessById: h.assertLakeAccessById,
    assertLakeAccessWithGrantsById: h.assertLakeAccessWithGrantsById,
    assertLakeWritable: h.assertLakeWritable,
    removeFileFromDataLake: h.removeFileFromDataLake,
    addFileToDataLake: h.addFileToDataLake,
  },
}));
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
  dataLakeRepository: { touchIfStable: h.touchIfStable, findByDatalakeTags: vi.fn().mockResolvedValue([]) },
  dataLakeAccessGrantRepository: {
    listByLake: vi.fn().mockResolvedValue([]),
    listActiveByLakes: vi.fn().mockResolvedValue([]),
    listByPrincipal: vi.fn().mockResolvedValue([]),
    findGrant: vi.fn().mockResolvedValue(null),
    upsertGrant: vi.fn().mockResolvedValue({}),
    removeGrant: vi.fn().mockResolvedValue(true),
    removeAllForLake: vi.fn().mockResolvedValue(0),
  },
  fabFileRepository: { setOwnerOrganizationIfUnchanged: vi.fn().mockResolvedValue(true) },
  userRepository: {
    findById: vi.fn().mockResolvedValue(null),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  organizationRepository: {
    findById: vi.fn().mockResolvedValue(null),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  lakeConfigChangeEventRepository: { record: vi.fn() },
  lakeMembershipChangeEventRepository: { record: vi.fn() },
  adminSettingsRepository: { findBySettingNames: vi.fn(), findAll: vi.fn() },
  lakeMembershipRemovalRepository: { upsertRemoval: vi.fn(), findLive: vi.fn().mockResolvedValue(null) },
  scopedSettingsRepository: { findOverrides: vi.fn().mockResolvedValue([]) },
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
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));

import handler from '../[fabFileId]';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const req = (
  method: string,
  query: Record<string, string>,
  body: unknown = undefined,
  apiKeyInfo?: { keyId: string; exposureCeiling?: string }
) => ({ method, query, body, user: { id: 'u1' }, apiKeyInfo, logger: {} }) as never;
const call = (r: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(r, res);

describe('DELETE /api/data-lakes/[id]/files/[fabFileId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.tx.length = 0;
    h.toAccessContext.mockResolvedValue({ userId: 'u1', isAdmin: false });
    h.assertLakeWritable.mockReturnValue(undefined);
    h.removeFileFromDataLake.mockResolvedValue({ success: true, fileCount: 2, totalSizeBytes: 30 });
    h.addFileToDataLake.mockResolvedValue({ success: true, fileCount: 3, totalSizeBytes: 40 });
  });

  it('removes the file against the RESOLVED lake and returns the service result verbatim', async () => {
    // The service must get the gate's resolved lake.id, never the raw query value (which differs
    // here on purpose, so forwarding the query instead would fail this test).
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake-oid-1', slug: 'my-lake' });
    const { res, json } = makeRes();

    await call(req('DELETE', { id: 'my-lake', fabFileId: 'f1' }), res);

    expect(h.removeFileFromDataLake).toHaveBeenCalledWith(
      { userId: 'u1', isAdmin: false },
      'lake-oid-1',
      'f1',
      expect.anything()
    );
    expect(json).toHaveBeenCalledWith({ success: true, fileCount: 2, totalSizeBytes: 30 });
  });

  /**
   * The audit wiring, asserted HERE because a services test structurally cannot see it: the service
   * takes both repositories as OPTIONAL and `recordLakeConfigChange` returns early when they are
   * absent, so a route that forgets them records nothing and reports success. That is exactly what
   * this route did - it passed a `logger` with no event repo, so the draft -> active flip a removal
   * can trigger was silently unrecorded and the logger had nothing to report. The services test
   * passed throughout, because its own fixture supplied the repos the route did not.
   */
  it('wires the config-audit repositories, so a removal that activates the lake is actually recorded', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake-oid-1', slug: 'my-lake' });
    const { res } = makeRes();

    await call(req('DELETE', { id: 'my-lake', fabFileId: 'f1' }), res);

    const adapters = h.removeFileFromDataLake.mock.calls[0][3] as {
      db: Record<string, unknown>;
      logger?: unknown;
    };
    expect(adapters.db.lakeConfigChangeEvents).toBeDefined();
    // adminSettings too: without it the retention lever is never read, so events land at the floor
    // default and the lever has no consumer on this path.
    expect(adapters.db.adminSettings).toBeDefined();
    // The restore record repository (#2248) - without it the removal writes no restore token and
    // the POST below can never find one.
    expect(adapters.db.lakeMembershipRemovals).toBeDefined();
  });

  it('does not remove anything when the access gate denies the lake', async () => {
    h.assertLakeAccessById.mockRejectedValue(new Error('Data lake not found'));
    const { res } = makeRes();

    await expect(call(req('DELETE', { id: 'lake1', fabFileId: 'f1' }), res)).rejects.toThrow(/not found/i);
    expect(h.removeFileFromDataLake).not.toHaveBeenCalled();
  });

  it('does not remove anything from a built-in read-only lake', async () => {
    // assertLakeWritable is what keeps a registry lake's prefixed tags out of reach of the
    // removal write, so the file-tag clear can never touch curated shared content.
    h.assertLakeAccessById.mockResolvedValue({ id: 'opti-knowledge', slug: 'opti' });
    h.assertLakeWritable.mockImplementation(() => {
      throw new Error('This data lake is built into the platform and is read-only');
    });
    const { res } = makeRes();

    await expect(call(req('DELETE', { id: 'opti', fabFileId: 'f1' }), res)).rejects.toThrow(/read-only/i);
    expect(h.removeFileFromDataLake).not.toHaveBeenCalled();
  });

  it('forwards an admin actor through to the service (untested before, so a route that hardcoded isAdmin: false would have gone unnoticed)', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1' });
    h.toAccessContext.mockResolvedValue({ userId: 'root', isAdmin: true });
    const { res } = makeRes();

    await call(req('DELETE', { id: 'lake1', fabFileId: 'f1' }), res);

    expect(h.removeFileFromDataLake).toHaveBeenCalledWith(
      { userId: 'root', isAdmin: true },
      'lake1',
      'f1',
      expect.anything()
    );
  });

  it('takes the actor from the access context, never from the request body', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1' });
    const { res } = makeRes();

    await call(req('DELETE', { id: 'lake1', fabFileId: 'f1' }, { userId: 'attacker', isAdmin: true }), res);

    expect(h.removeFileFromDataLake).toHaveBeenCalledWith(
      { userId: 'u1', isAdmin: false },
      'lake1',
      'f1',
      expect.anything()
    );
  });

  it('DELETE: runs the gate and the write inside one transaction, then touches the resolved lake last', async () => {
    h.assertLakeAccessById.mockImplementation(async () => {
      h.tx.push('gate');
      return { id: 'lake-oid-1', slug: 'my-lake' };
    });
    h.removeFileFromDataLake.mockImplementation(async () => {
      h.tx.push('write');
      return { success: true };
    });
    h.touchIfStable.mockImplementation(async () => {
      h.tx.push('touch');
      return true;
    });
    const { res } = makeRes();

    await call(req('DELETE', { id: 'my-lake', fabFileId: 'f1' }), res);

    expect(h.tx).toEqual(['enter', 'gate', 'write', 'touch', 'exit']);
    expect(h.touchIfStable).toHaveBeenCalledWith('lake-oid-1');
  });

  it('DELETE: neither writes nor touches when the gate throws', async () => {
    h.assertLakeAccessById.mockRejectedValue(new Error('Data lake not found'));
    const { res } = makeRes();

    await expect(call(req('DELETE', { id: 'lake1', fabFileId: 'f1' }), res)).rejects.toThrow(/not found/i);
    expect(h.removeFileFromDataLake).not.toHaveBeenCalled();
    expect(h.touchIfStable).not.toHaveBeenCalled();
  });
});

describe('POST /api/data-lakes/[id]/files/[fabFileId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.tx.length = 0;
    h.toAccessContext.mockResolvedValue({ userId: 'u1', isAdmin: false });
    h.assertLakeWritable.mockReturnValue(undefined);
    h.addFileToDataLake.mockResolvedValue({ success: true, fileCount: 3, totalSizeBytes: 40 });
  });

  it('adds the file against the RESOLVED lake and returns the service result verbatim', async () => {
    h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: { id: 'lake-oid-1', slug: 'my-lake' }, grants: [] });
    const { res, json } = makeRes();

    await call(req('POST', { id: 'my-lake', fabFileId: 'f1' }), res);

    expect(h.addFileToDataLake).toHaveBeenCalledWith(
      { userId: 'u1', isAdmin: false },
      'lake-oid-1',
      'f1',
      expect.anything()
    );
    expect(json).toHaveBeenCalledWith({ success: true, fileCount: 3, totalSizeBytes: 40 });
  });

  it('wires the removal-record repository and the admission-contract settings repositories', async () => {
    h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: { id: 'lake-oid-1', slug: 'my-lake' }, grants: [] });
    const { res } = makeRes();

    await call(req('POST', { id: 'my-lake', fabFileId: 'f1' }), res);

    const adapters = h.addFileToDataLake.mock.calls[0][3] as { db: Record<string, unknown> };
    expect(adapters.db.lakeMembershipRemovals).toBeDefined();
    expect(adapters.db.adminSettings).toBeDefined();
    expect(adapters.db.scopedSettings).toBeDefined();
  });

  it('runs the MCP-key lake gate for an MCP credential before adding', async () => {
    h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: { id: 'lake-oid-1', slug: 'my-lake' }, grants: [] });
    const mcpKey = { keyId: 'key-1', exposureCeiling: 'private' };
    await call(req('POST', { id: 'my-lake', fabFileId: 'f1' }, undefined, mcpKey), makeRes().res);
    expect(h.gate).toHaveBeenCalledWith(
      expect.objectContaining({ lakeIdOrSlug: 'my-lake', rawFileId: 'f1', userId: 'u1', credentialKeyId: 'key-1' })
    );
    expect(h.addFileToDataLake).toHaveBeenCalledTimes(1);
  });

  it('rechecks the MCP-key gate inside the membership transaction before the write', async () => {
    const currentLake = { id: 'lake-1', isPublic: true };
    h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: currentLake, grants: [] });
    const refusal = new Error('The lake changed before the file was added.');
    const checkLake = vi.fn(() => {
      expect(h.tx).toEqual(['enter']);
      throw refusal;
    });
    h.gate.mockResolvedValueOnce(checkLake);

    const mcpKey = { keyId: 'key-1', exposureCeiling: 'private' };
    await expect(call(req('POST', { id: 'lake-1', fabFileId: 'f1' }, undefined, mcpKey), makeRes().res)).rejects.toBe(
      refusal
    );
    expect(checkLake).toHaveBeenCalledWith(currentLake, []);
    expect(h.addFileToDataLake).not.toHaveBeenCalled();
    expect(h.touchIfStable).not.toHaveBeenCalled();
    expect(h.tx).toEqual(['enter', 'exit']);
  });

  it.each([
    ['refuses a lake the key owner does not own (403)', Object.assign(new Error('not yours'), { statusCode: 403 })],
    ['holds a shared lake for approval (202)', Object.assign(new Error('needs confirmation'), { statusCode: 202 })],
  ])('adds nothing when the MCP-key gate %s', async (_label, err) => {
    h.gate.mockRejectedValueOnce(err);
    const mcpKey = { keyId: 'key-1', exposureCeiling: 'private' };
    await expect(call(req('POST', { id: 'my-lake', fabFileId: 'f1' }, undefined, mcpKey), makeRes().res)).rejects.toBe(
      err
    );
    expect(h.addFileToDataLake).not.toHaveBeenCalled();
  });

  it('skips the MCP-key lake gate for a session or a plain API key', async () => {
    h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: { id: 'lake-oid-1', slug: 'my-lake' }, grants: [] });
    await call(req('POST', { id: 'my-lake', fabFileId: 'f1' }), makeRes().res);
    await call(req('POST', { id: 'my-lake', fabFileId: 'f1' }, undefined, { keyId: 'key-1' }), makeRes().res);
    expect(h.gate).not.toHaveBeenCalled();
    expect(h.addFileToDataLake).toHaveBeenCalledTimes(2);
  });

  it('does not add anything when the access gate denies the lake', async () => {
    h.assertLakeAccessWithGrantsById.mockRejectedValue(new Error('Data lake not found'));
    const { res } = makeRes();

    await expect(call(req('POST', { id: 'lake1', fabFileId: 'f1' }), res)).rejects.toThrow(/not found/i);
    expect(h.addFileToDataLake).not.toHaveBeenCalled();
  });

  it('does not add anything to a built-in read-only lake', async () => {
    h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: { id: 'opti-knowledge', slug: 'opti' }, grants: [] });
    h.assertLakeWritable.mockImplementation(() => {
      throw new Error('This data lake is built into the platform and is read-only');
    });
    const { res } = makeRes();

    await expect(call(req('POST', { id: 'opti', fabFileId: 'f1' }), res)).rejects.toThrow(/read-only/i);
    expect(h.addFileToDataLake).not.toHaveBeenCalled();
  });

  it('takes the actor from the access context, never from the request body', async () => {
    h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: { id: 'lake1' }, grants: [] });
    const { res } = makeRes();

    await call(req('POST', { id: 'lake1', fabFileId: 'f1' }, { userId: 'attacker', isAdmin: true }), res);

    expect(h.addFileToDataLake).toHaveBeenCalledWith(
      { userId: 'u1', isAdmin: false },
      'lake1',
      'f1',
      expect.anything()
    );
  });

  // The whole point of #2248's Key Decision 2: the restore tags come from the server's own
  // removal record, never from anything the client sends. A `restoreTags` field must be inert.
  it('ignores a restoreTags field in the body entirely', async () => {
    h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: { id: 'lake1' }, grants: [] });
    const { res } = makeRes();

    await call(req('POST', { id: 'lake1', fabFileId: 'f1' }, { restoreTags: ['forged:tag'] }), res);

    expect(h.addFileToDataLake).toHaveBeenCalledWith(
      { userId: 'u1', isAdmin: false },
      'lake1',
      'f1',
      expect.anything()
    );
  });

  it('POST: runs the gate and the write inside one transaction, then touches the resolved lake last', async () => {
    h.assertLakeAccessWithGrantsById.mockImplementation(async () => {
      h.tx.push('gate');
      return { lake: { id: 'lake-oid-1', slug: 'my-lake' }, grants: [] };
    });
    h.addFileToDataLake.mockImplementation(async () => {
      h.tx.push('write');
      return { success: true };
    });
    h.touchIfStable.mockImplementation(async () => {
      h.tx.push('touch');
      return true;
    });
    const { res } = makeRes();

    await call(req('POST', { id: 'my-lake', fabFileId: 'f1' }), res);

    expect(h.tx).toEqual(['enter', 'gate', 'write', 'touch', 'exit']);
    expect(h.touchIfStable).toHaveBeenCalledWith('lake-oid-1');
  });

  it('POST: neither writes nor touches when the gate throws', async () => {
    h.assertLakeAccessWithGrantsById.mockRejectedValue(new Error('Data lake not found'));
    const { res } = makeRes();

    await expect(call(req('POST', { id: 'lake1', fabFileId: 'f1' }), res)).rejects.toThrow(/not found/i);
    expect(h.addFileToDataLake).not.toHaveBeenCalled();
    expect(h.touchIfStable).not.toHaveBeenCalled();
  });
});
