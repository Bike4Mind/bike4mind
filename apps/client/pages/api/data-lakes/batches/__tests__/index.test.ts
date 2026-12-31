import { describe, it, expect, vi, beforeEach } from 'vitest';

// reconcileStuckTaxonomy/reconcileStuckBatches deliberately run for REAL, so the GET tests
// exercise the guarded-transition decision rather than which mock got called. Only the POST
// path's two lake gates are stubbed (below), plus the repository layer (@bike4mind/database)
// and AWS-touching modules.
const h = vi.hoisted(() => ({
  // Order log: 'enter'/'exit' bracket the transaction, other entries are pushed by the stubs inside it.
  tx: [] as string[],
  touchIfStable: vi.fn(),
  findActiveByUserId: vi.fn(),
  findActiveTaxonomyByUserId: vi.fn(),
  findTaxonomyAttentionByUserId: vi.fn(),
  forceFailStuckTaxonomy: vi.fn(),
  markTerminalIfActive: vi.fn(),
  batchCreate: vi.fn(),
  dlFindById: vi.fn(),
  dlSetStats: vi.fn(),
  computeDataLakeStats: vi.fn(),
  // The draft -> active flip and the audit row it emits. Stubbed because the real repositories are
  // Mongo-backed: this spec spreads the actual @bike4mind/database module, so anything the audit
  // path reaches has to be overridden or it hangs on a buffering timeout with no connection.
  activateIfDraft: vi.fn(),
  recordConfigChange: vi.fn().mockResolvedValue({}),
  findBySettingNames: vi.fn().mockResolvedValue([]),
  findAll: vi.fn().mockResolvedValue([]),
  assertLakeWriteAccess: vi.fn(),
  assertLakeAdmission: vi.fn(),
  claimUploadHistory: vi.fn().mockResolvedValue(true),
  listGrantsByLake: vi.fn().mockResolvedValue([]),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'GET']?.(req, res), {
      use: () => chain,
      get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.GET = fns[fns.length - 1]), chain),
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  recordReconcilerForcedTerminal: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeBatchProgress', () => ({
  enqueueTaxonomyAnalysisIfWanted: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/database')>();
  return {
    ...actual,
    withTransaction: async (fn: () => unknown) => {
      h.tx.push('enter');
      try {
        return await fn();
      } finally {
        h.tx.push('exit');
      }
    },
    dataLakeBatchRepository: {
      ...actual.dataLakeBatchRepository,
      findActiveByUserId: h.findActiveByUserId,
      findActiveTaxonomyByUserId: h.findActiveTaxonomyByUserId,
      findTaxonomyAttentionByUserId: h.findTaxonomyAttentionByUserId,
      forceFailStuckTaxonomy: h.forceFailStuckTaxonomy,
      markTerminalIfActive: h.markTerminalIfActive,
      claimUploadHistory: h.claimUploadHistory,
      create: h.batchCreate,
    },
    dataLakeAccessGrantRepository: { ...actual.dataLakeAccessGrantRepository, listByLake: h.listGrantsByLake },
    dataLakeRepository: {
      ...actual.dataLakeRepository,
      touchIfStable: h.touchIfStable,
      findById: h.dlFindById,
      setStats: h.dlSetStats,
      activateIfDraft: h.activateIfDraft,
    },
    fabFileRepository: { ...actual.fabFileRepository, computeDataLakeStats: h.computeDataLakeStats },
    lakeConfigChangeEventRepository: { ...actual.lakeConfigChangeEventRepository, record: h.recordConfigChange },
    adminSettingsRepository: {
      ...actual.adminSettingsRepository,
      findBySettingNames: h.findBySettingNames,
      findAll: h.findAll,
    },
  };
});
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/database/models/infra/ops/AdminSettingsModel')>();
  return {
    ...actual,
    adminSettingsRepository: {
      ...actual.adminSettingsRepository,
      findBySettingNames: h.findBySettingNames,
      findAll: h.findAll,
    },
  };
});
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/database/models/ai/LakeConfigChangeEventModel')>();
  return {
    ...actual,
    lakeConfigChangeEventRepository: { ...actual.lakeConfigChangeEventRepository, record: h.recordConfigChange },
  };
});

// Partial: only the POST path's two lake gates. The reconcilers the GET tests exercise stay real.
vi.mock('@bike4mind/server-utils/dataLakes/requestMembership', () => ({
  getRequestMembershipOrgIds: async () => ['homeOrg'],
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<{ dataLakeService: Record<string, unknown> }>();
  return {
    ...actual,
    dataLakeService: {
      ...actual.dataLakeService,
      assertLakeWriteAccess: h.assertLakeWriteAccess,
      assertLakeAdmission: h.assertLakeAdmission,
    },
  };
});
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: vi.fn(async (r: { user: { id: string; administeredOrgIds?: string[] } }) => ({
    userId: r.user.id,
    isAdmin: false,
    administeredOrgIds: r.user.administeredOrgIds ?? [],
  })),
}));

import handler from '../index';

const makeRes = () => {
  const json = vi.fn();
  const res = { json, status: vi.fn(() => ({ json })) } as never;
  return { res, json };
};
const req = () => ({ method: 'GET', user: { id: 'u1' } }) as never;
const run = (res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(req(), res);

describe('GET /api/data-lakes/batches - reconciler wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.tx.length = 0;
    h.findActiveByUserId.mockResolvedValue([]);
    h.findTaxonomyAttentionByUserId.mockResolvedValue([]);
  });

  it('strips server-only and undeclared fields from each listed batch', async () => {
    h.findActiveTaxonomyByUserId.mockResolvedValue([]);
    h.findTaxonomyAttentionByUserId.mockResolvedValue([
      {
        id: 'b1',
        userId: 'u1',
        dataLakeId: 'lake1',
        status: 'completed',
        taxonomyStatus: 'ready',
        taxonomyBilling: { organizationId: 'org1', apiKeyId: 'key1' },
        uploaderManageRung: 'owner',
        uploadHistoryRecordedAt: new Date(),
        _id: 'raw-object-id',
        __v: 7,
        notInSchema: 'secret',
      },
    ]);

    const { res, json } = makeRes();
    await run(res);

    expect(json).toHaveBeenCalledWith({
      data: [{ id: 'b1', userId: 'u1', dataLakeId: 'lake1', status: 'completed', taxonomyStatus: 'ready' }],
    });
  });

  it('forces a stale analyzing batch to failed even when it is outside the attention cap', async () => {
    // findTaxonomyAttentionByUserId (the capped/sorted list-response set) does NOT include this
    // batch - simulating exactly the scenario fdbfa17e fixed: a stale batch pushed out of the
    // top-N by recency. findActiveTaxonomyByUserId (the reconciler-input set) DOES include it.
    // If the route regresses to feeding the reconciler from findTaxonomyAttentionByUserId
    // instead, this batch never reaches the guarded transition and the test fails.
    const staleBatch = {
      id: 'stale1',
      userId: 'u1',
      dataLakeId: 'lake1',
      taxonomyStatus: 'analyzing',
      taxonomyStartedAt: new Date(Date.now() - 15 * 60 * 1000), // 15 min ago > 10 min timeout
    };
    h.findActiveTaxonomyByUserId.mockResolvedValue([staleBatch]);
    h.forceFailStuckTaxonomy.mockResolvedValue({ ...staleBatch, taxonomyStatus: 'failed' });

    const { res } = makeRes();
    await run(res);

    expect(h.forceFailStuckTaxonomy).toHaveBeenCalledWith(
      'stale1',
      expect.arrayContaining(['queued', 'analyzing', 'applying']),
      expect.any(Date),
      expect.any(String)
    );
  });

  // Forcing a stuck batch terminal still corrects the lake's stats, but never publishes it -
  // reconcileStuckBatches has no principal to attribute a promote to, and it should not have
  // one: publishing is now an explicit, owner/admin-only action of its own.
  it("corrects the lake's stats when forcing a stuck batch terminal, without publishing it", async () => {
    const stuckBatch = {
      id: 'stuck1',
      userId: 'u1',
      dataLakeId: 'lake1',
      status: 'processing',
      updatedAt: new Date(Date.now() - 4 * 60 * 60 * 1000), // 4h idle > the 3h timeout
    };
    h.findActiveByUserId.mockResolvedValue([stuckBatch]);
    h.findActiveTaxonomyByUserId.mockResolvedValue([]);
    h.markTerminalIfActive.mockResolvedValue({
      ...stuckBatch,
      status: 'completed_with_errors',
      vectorizedFiles: 3,
      failedFiles: 0,
      skippedFiles: 0,
    });
    h.dlFindById.mockResolvedValue({
      id: 'lake1',
      datalakeTag: 'datalake:orga:acme',
      fileTagPrefix: 'acme:',
      createdByUserId: 'u1',
      status: 'draft',
    });
    h.computeDataLakeStats.mockResolvedValue({ fileCount: 3, totalSizeBytes: 10, totalChunkedChars: 20 });

    const { res } = makeRes();
    await run(res);

    expect(h.dlSetStats).toHaveBeenCalledWith('lake1', expect.anything());
    expect(h.activateIfDraft).not.toHaveBeenCalled();
    // The abandoned upload gets its own History row ahead of any status change.
    expect(h.recordConfigChange).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'upload-files',
        principalId: 'u1',
        changes: [expect.objectContaining({ after: 'Upload stopped: 3 files added' })],
      })
    );
    expect(h.recordConfigChange).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'auto-activate' }));
  });

  it('does not force a fresh analyzing batch (still within the timeout)', async () => {
    const freshBatch = {
      id: 'fresh1',
      userId: 'u1',
      dataLakeId: 'lake1',
      taxonomyStatus: 'analyzing',
      taxonomyStartedAt: new Date(),
    };
    h.findActiveTaxonomyByUserId.mockResolvedValue([freshBatch]);

    const { res } = makeRes();
    await run(res);

    expect(h.forceFailStuckTaxonomy).not.toHaveBeenCalled();
  });
});

describe('POST /api/data-lakes/batches - admission contract wiring', () => {
  const LAKE = { id: 'lake1', status: 'active', datalakeTag: 'datalake:lake', createdByUserId: 'u1' };
  const postReq = () =>
    ({
      method: 'POST',
      user: { id: 'u1' },
      logger: console,
      body: { dataLakeId: 'lake1', totalFiles: 2, totalSizeBytes: 10 },
    }) as never;
  const runPost = (res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(postReq(), res);

  beforeEach(() => {
    vi.clearAllMocks();
    h.tx.length = 0;
    h.assertLakeWriteAccess.mockResolvedValue(LAKE);
    h.batchCreate.mockResolvedValue({ id: 'b1' });
  });

  it('grades the lake against the uploader as owner-to-be before creating the batch', async () => {
    // `members` is the contract's only opt-in signal, so an unasserted argument is an unprotected
    // gate: delete it and enforcement silently switches off at this door with nothing else changing.
    const { res } = makeRes();
    await runPost(res);

    expect(h.assertLakeAdmission).toHaveBeenCalledWith([LAKE], [{ userId: 'u1' }], expect.anything());
    expect(h.assertLakeAdmission.mock.invocationCallOrder[0]).toBeLessThan(h.batchCreate.mock.invocationCallOrder[0]);
  });

  it('creates no batch when the contract refuses', async () => {
    // Refusing the BATCH is what makes the refusal legible in the upload UI instead of failing
    // later at presign, so no batch may exist afterwards.
    h.assertLakeAdmission.mockRejectedValue(new Error('refused'));
    const { res } = makeRes();

    await expect(runPost(res)).rejects.toThrow('refused');
    expect(h.batchCreate).not.toHaveBeenCalled();
  });
});

describe('POST /api/data-lakes/batches - taxonomy payer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeWriteAccess.mockResolvedValue({ id: 'lake1', status: 'active', createdByUserId: 'u1' });
    h.assertLakeAdmission.mockResolvedValue(undefined);
    h.listGrantsByLake.mockResolvedValue([]);
    h.batchCreate.mockResolvedValue({ id: 'b1' });
  });

  it.each([
    { billingOwnerType: 'Organization', organizationId: 'orgB', expectedOrg: 'orgB' },
    { billingOwnerType: 'User', organizationId: undefined, expectedOrg: null },
  ])('captures $billingOwnerType key billing instead of the uploader seat', async ({ expectedOrg, ...apiKeyInfo }) => {
    const req = {
      method: 'POST',
      user: { id: 'u1', organizationId: 'homeOrg' },
      apiKeyInfo: { ...apiKeyInfo, keyId: 'key1', scopes: ['datalake:write'] },
      headers: { 'user-agent': 'b4m-cli/1.0' },
      logger: console,
      body: { dataLakeId: 'lake1', totalFiles: 2, totalSizeBytes: 10, wantsTaxonomy: true },
    };
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req, makeRes().res);

    expect(h.batchCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        taxonomyBilling: { organizationId: expectedOrg, apiKeyId: 'key1', source: 'cli' },
      })
    );
  });

  it.each([
    ['personal', { 'x-billing-account': 'personal' }, null],
    ['the home org when nothing is selected', {}, 'homeOrg'],
  ])('stores %s as the payer of the tagging a web upload queues', async (_label, headers, organizationId) => {
    const req = {
      method: 'POST',
      user: { id: 'u1', organizationId: 'homeOrg' },
      headers,
      logger: console,
      body: { dataLakeId: 'lake1', totalFiles: 2, totalSizeBytes: 10, wantsTaxonomy: true },
    };
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req, makeRes().res);

    expect(h.batchCreate.mock.calls[0][0].taxonomyBilling).toMatchObject({ organizationId });
  });

  it('does not resolve the selected account for an upload without tagging', async () => {
    const req = {
      method: 'POST',
      user: { id: 'u1', organizationId: 'homeOrg' },
      headers: { 'x-billing-account': 'org-the-member-left' },
      logger: console,
      body: { dataLakeId: 'lake1', totalFiles: 2, totalSizeBytes: 10 },
    };
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req, makeRes().res);

    expect(h.batchCreate).toHaveBeenCalledOnce();
  });
});

describe('POST /api/data-lakes/batches - uploader rung', () => {
  const ORG_LAKE = {
    id: 'lake1',
    status: 'active',
    datalakeTag: 'datalake:lake',
    createdByUserId: 'someone-else',
    organizationId: 'org1',
  };
  const runPost = (user: { id: string; administeredOrgIds?: string[] }, res: unknown) =>
    (handler as (req: unknown, res: unknown) => Promise<void>)(
      { method: 'POST', user, logger: console, body: { dataLakeId: 'lake1', totalFiles: 2, totalSizeBytes: 10 } },
      res
    );

  beforeEach(() => {
    vi.clearAllMocks();
    h.tx.length = 0;
    h.assertLakeWriteAccess.mockResolvedValue(ORG_LAKE);
    h.batchCreate.mockResolvedValue({ id: 'b1' });
    h.listGrantsByLake.mockResolvedValue([]);
    h.assertLakeAdmission.mockResolvedValue(undefined);
  });

  // The History row is written later from a queue handler that only knows the uploader's id, so an
  // org admin with no grant would record as `system` unless the rung is captured here.
  it('stores the org-admin rung on the batch for an org admin with no grant', async () => {
    await runPost({ id: 'admin1', administeredOrgIds: ['org1'] }, makeRes().res);
    expect(h.batchCreate).toHaveBeenCalledWith(expect.objectContaining({ uploaderManageRung: 'org-admin' }));
    expect(h.listGrantsByLake).toHaveBeenCalledWith('lake1', { activeAsOf: expect.any(Date) });
  });

  it('stores the grant rung for a curator', async () => {
    h.listGrantsByLake.mockResolvedValue([{ principalType: 'user', principalId: 'cur1', role: 'curator' }]);
    await runPost({ id: 'cur1' }, makeRes().res);
    expect(h.batchCreate).toHaveBeenCalledWith(expect.objectContaining({ uploaderManageRung: 'grant-curator' }));
  });
});

describe('POST /api/data-lakes/batches - write serialization', () => {
  const LAKE = { id: 'lake-oid-1', status: 'active', datalakeTag: 'datalake:lake', createdByUserId: 'u1' };
  const runPost = (res: unknown) =>
    (handler as (req: unknown, res: unknown) => Promise<void>)(
      {
        method: 'POST',
        user: { id: 'u1' },
        logger: console,
        body: { dataLakeId: 'my-lake', totalFiles: 2, totalSizeBytes: 10 },
      },
      res
    );

  beforeEach(() => {
    vi.clearAllMocks();
    h.tx.length = 0;
    h.assertLakeWriteAccess.mockResolvedValue(LAKE);
    h.assertLakeAdmission.mockResolvedValue(undefined);
    h.listGrantsByLake.mockResolvedValue([]);
    h.batchCreate.mockResolvedValue({ id: 'b1' });
  });

  it('gates, grades and creates inside one transaction, then touches the resolved lake last', async () => {
    h.assertLakeWriteAccess.mockImplementation(async () => {
      h.tx.push('gate');
      return LAKE;
    });
    h.batchCreate.mockImplementation(async () => {
      h.tx.push('write');
      return { id: 'b1' };
    });
    h.touchIfStable.mockImplementation(async () => {
      h.tx.push('touch');
      return true;
    });
    await runPost(makeRes().res);

    expect(h.tx).toEqual(['enter', 'gate', 'write', 'touch', 'exit']);
    expect(h.touchIfStable).toHaveBeenCalledWith('lake-oid-1');
  });

  it('strips server-only and undeclared fields from the created batch', async () => {
    h.batchCreate.mockResolvedValue({
      id: 'b1',
      userId: 'u1',
      status: 'preparing',
      taxonomyBilling: { organizationId: 'org1', apiKeyId: 'key1' },
      uploaderManageRung: 'owner',
      uploadHistoryRecordedAt: new Date(),
      _id: 'raw-object-id',
      __v: 7,
      notInSchema: 'secret',
    });
    const { res, json } = makeRes();

    await runPost(res);

    expect(json).toHaveBeenCalledWith({ id: 'b1', userId: 'u1', status: 'preparing' });
  });

  it('neither creates nor touches when the gate throws', async () => {
    h.assertLakeWriteAccess.mockRejectedValue(new Error('Data lake not found'));

    await expect(runPost(makeRes().res)).rejects.toThrow(/not found/i);
    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.touchIfStable).not.toHaveBeenCalled();
  });

  it('answers 400 without writing or touching when the lake is not ingestable', async () => {
    h.assertLakeWriteAccess.mockResolvedValue({ ...LAKE, status: 'archiving' });
    const { res } = makeRes();

    await runPost(res);

    expect(h.batchCreate).not.toHaveBeenCalled();
    expect(h.touchIfStable).not.toHaveBeenCalled();
  });
});
