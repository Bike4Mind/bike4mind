import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  assertLakeAccessById: vi.fn(),
  assertLakeWritable: vi.fn(),
  archiveDataLake: vi.fn(),
  deleteDataLake: vi.fn(),
  unarchiveDataLake: vi.fn(),
  restoreDeletedDataLake: vi.fn(),
  promoteDataLake: vi.fn(),
  demoteDataLake: vi.fn(),
  cleanupDeletedDataLake: vi.fn(),
  acceptDataLakePurge: vi.fn(),
  releasePurgingToDeleted: vi.fn(),
  // Real admin-or-creator logic (not a bare stub) so the cleanup action's canManageLake call
  // behaves identically to production for these tests, including the blank-identity case.
  canManageLake: vi.fn(
    (lake: { createdByUserId?: string }, actor: { userId?: string; isAdmin: boolean }) =>
      actor.isAdmin || (!!actor.userId && !!lake.createdByUserId && lake.createdByUserId === actor.userId)
  ),
  loadActiveLakeGrants: vi.fn().mockResolvedValue([]),
  openSearchRetrievalIndex: vi.fn(() => ({ removeForDataLake: vi.fn() })),
  sendToQueue: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
  getSourceQueueUrl: vi.fn(() => 'https://sqs.example.com/data-lake-cleanup'),
  toAccessContext: vi.fn(async () => ({ userId: 'u1', isAdmin: false })),
  selfHostOpenSearchEnabled: vi.fn(() => false),
  disableDriveConnectionForLake: vi.fn(),
  enableDriveConnectionForLake: vi.fn(),
  disableGitHubConnectionForLake: vi.fn(),
  enableGitHubConnectionForLake: vi.fn(),
  isLakePlanAllowed: vi.fn(async () => true),
  inTransaction: [] as string[],
  commitError: undefined as Error | undefined,
  retryAfterAbort: false,
}));

// baseApi mock: callable chain routed by req.method (same shape as the serve/gears tests).
vi.mock('@bike4mind/server-utils/auth/sideAppRefusal', () => ({ recordSideAppRefusal: vi.fn() }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'POST']?.(req, res), {
      use: () => chain,
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    assertLakeAccessById: h.assertLakeAccessById,
    assertLakeWritable: h.assertLakeWritable,
    archiveDataLake: h.archiveDataLake,
    deleteDataLake: h.deleteDataLake,
    unarchiveDataLake: h.unarchiveDataLake,
    restoreDeletedDataLake: h.restoreDeletedDataLake,
    promoteDataLake: h.promoteDataLake,
    demoteDataLake: h.demoteDataLake,
    cleanupDeletedDataLake: h.cleanupDeletedDataLake,
    acceptDataLakePurge: h.acceptDataLakePurge,
    canManageLake: h.canManageLake,
    openSearchRetrievalIndex: h.openSearchRetrievalIndex,
    loadActiveLakeGrants: h.loadActiveLakeGrants,
  },
}));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: {},
  memoryLedgerRepository: { markSourceShredded: vi.fn().mockResolvedValue(0) },
  withTransaction: async (fn: () => unknown) => {
    h.inTransaction.push('enter');
    try {
      // Simulates a transient abort after a successful first attempt, then the retry.
      if (h.retryAfterAbort) await fn();
      const result = await fn();
      // Simulates a commit that fails AFTER the callback succeeded (e.g. an unknown commit result).
      if (h.commitError) throw h.commitError;
      return result;
    } finally {
      h.inTransaction.push('exit');
    }
  },
  dataLakeRepository: { releasePurgingToDeleted: h.releasePurgingToDeleted },
  // The config-audit repos this route wires (see lakeConfigAuditDb). Stubbed rather than
  // omitted because the mock replaces the whole module: a missing export is an import-time
  // failure, not a silent undefined.
  lakeConfigChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  lakeMembershipChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  adminSettingsRepository: {
    findBySettingNames: vi.fn().mockResolvedValue([]),
    findAll: vi.fn().mockResolvedValue([]),
  },
  dataLakeBatchRepository: {},
  dataLakeAccessGrantRepository: {
    listByLake: vi.fn().mockResolvedValue([]),
    listActiveByLakes: vi.fn().mockResolvedValue([]),
    listByPrincipal: vi.fn().mockResolvedValue([]),
    findGrant: vi.fn().mockResolvedValue(null),
    upsertGrant: vi.fn().mockResolvedValue({}),
    removeGrant: vi.fn().mockResolvedValue(true),
    removeAllForLake: vi.fn().mockResolvedValue(0),
  },
  fabFileRepository: {},
  fabFileChunkRepository: {},
  userRepository: { incrementCurrentStorage: vi.fn() },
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
vi.mock('@bike4mind/fab-pipeline', () => ({ FabFileChunkSearchIndex: {} }));
vi.mock('@bike4mind/db-core', () => ({ selfHostOpenSearchEnabled: h.selfHostOpenSearchEnabled }));
// The plan gate has its own tests (server/entitlements/lakePlanGate.test.ts).
vi.mock('@server/entitlements/lakePlanGate', () => ({ isLakePlanAllowed: h.isLakePlanAllowed }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({ getSourceQueueUrl: h.getSourceQueueUrl }));
vi.mock('@bike4mind/server-utils/integrations/google/drive/common', () => ({
  disableDriveConnectionForLake: h.disableDriveConnectionForLake,
  enableDriveConnectionForLake: h.enableDriveConnectionForLake,
}));
vi.mock('@bike4mind/server-utils/integrations/github/dataLake/githubLakeConnection', () => ({
  disableGitHubConnectionForLake: h.disableGitHubConnectionForLake,
  enableGitHubConnectionForLake: h.enableGitHubConnectionForLake,
}));

import handler from '../lifecycle';
import { fabFileChunkRepository, userRepository } from '@bike4mind/database';

const makeRes = () => {
  const json = vi.fn();
  const res = { json, status: vi.fn(() => ({ json })) } as never;
  return { res, json, statusJson: json };
};
const req = (body: unknown) =>
  ({
    method: 'POST',
    query: { id: 'lake1' },
    body,
    logger: { error: h.loggerError, warn: h.loggerWarn, info: h.loggerInfo },
  }) as never;

// The route must release with the very claim id it handed the service, so the release can only
// match a claim this request took.
const expectReleasedOwnClaim = () => {
  const claimId = h.acceptDataLakePurge.mock.calls[0][2];
  expect(claimId).toEqual(expect.any(String));
  expect(h.releasePurgingToDeleted).toHaveBeenCalledWith('lake1', claimId);
};

describe('POST /api/data-lakes/[id]/lifecycle - cleanup action (enqueue offload)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeWritable.mockReturnValue(undefined);
    h.sendToQueue.mockResolvedValue(undefined);
    h.acceptDataLakePurge.mockResolvedValue(undefined);
  });

  it('enqueues the cleanup and returns 202 for the owner without running the sweep inline', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res);

    expect(h.sendToQueue).toHaveBeenCalledWith('https://sqs.example.com/data-lake-cleanup', {
      dataLakeId: 'lake1',
      actor: { userId: 'u1', isAdmin: false },
      purgeClaimId: expect.any(String),
    });
    // The message carries the very claim the request accepted, so the consumer's release is keyed.
    expect(h.sendToQueue.mock.calls[0][1].purgeClaimId).toBe(h.acceptDataLakePurge.mock.calls[0][2]);
    expect(h.cleanupDeletedDataLake).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(202);
  });

  it('claims the purge BEFORE enqueueing, so the lake leaves the deleted list first (#1744)', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    const order: string[] = [];
    h.acceptDataLakePurge.mockImplementation(async () => void order.push('accept'));
    h.sendToQueue.mockImplementation(async () => void order.push('enqueue'));
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res);

    // Ordering is the fix, not an implementation detail: enqueue-first leaves the accept window
    // this issue is about wide open, because the sweep can complete before the status ever moves.
    expect(order).toEqual(['accept', 'enqueue']);
    expect(h.acceptDataLakePurge).toHaveBeenCalledWith(
      { userId: 'u1', isAdmin: false },
      'lake1',
      expect.any(String),
      expect.anything()
    );
  });

  it('releases the claim when the enqueue fails, so the lake cannot strand in purging', async () => {
    // Without the release this is the one unrecoverable outcome: no list shows a purging lake, and
    // with no message enqueued there is nothing to alarm on or replay - only a manual DB edit.
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    h.sendToQueue.mockRejectedValue(new Error('sqs unavailable'));
    const { res } = makeRes();
    await expect(
      (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res)
    ).rejects.toThrow(/sqs unavailable/);

    expectReleasedOwnClaim();
    expect(res.status).not.toHaveBeenCalledWith(202);
  });

  it('rethrows the original enqueue error when the release itself fails', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    h.sendToQueue.mockRejectedValue(new Error('sqs unavailable'));
    h.releasePurgingToDeleted.mockRejectedValueOnce(new Error('mongo down'));
    const { res } = makeRes();
    await expect(
      (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res)
    ).rejects.toThrow(/sqs unavailable/);

    expectReleasedOwnClaim();
    expect(h.loggerError).toHaveBeenCalledWith(
      expect.stringContaining('could not release the purge claim'),
      expect.objectContaining({ dataLakeId: 'lake1', error: 'mongo down' })
    );
  });

  it('releases the claim when the transaction fails after the claim, so the lake cannot strand in purging', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    h.commitError = new Error('commit result unknown');
    const { res } = makeRes();
    try {
      await expect(
        (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res)
      ).rejects.toThrow(/commit result unknown/);
    } finally {
      h.commitError = undefined;
    }

    expectReleasedOwnClaim();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('releases only its own claim id when a retry loses the claim its aborted first attempt had taken', async () => {
    // Attempt 1 claimed and was then aborted (rolled back); attempt 2 finds a concurrent purge holds
    // the claim. An anonymous release would put THAT purge's lake back in the deleted list mid-sweep;
    // keyed to our id it matches nothing.
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    h.acceptDataLakePurge
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Data lake must be soft-deleted before cleanup'));
    h.retryAfterAbort = true;
    const { res } = makeRes();
    try {
      await expect(
        (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res)
      ).rejects.toThrow(/soft-deleted/i);
    } finally {
      h.retryAfterAbort = false;
    }

    expect(h.acceptDataLakePurge).toHaveBeenCalledTimes(2);
    expect(h.acceptDataLakePurge.mock.calls[0][2]).toBe(h.acceptDataLakePurge.mock.calls[1][2]);
    expectReleasedOwnClaim();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('enqueues once and releases nothing when an aborted first attempt is retried successfully', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    h.retryAfterAbort = true;
    const { res } = makeRes();
    try {
      await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res);
    } finally {
      h.retryAfterAbort = false;
    }

    expect(h.acceptDataLakePurge).toHaveBeenCalledTimes(2);
    expect(h.sendToQueue).toHaveBeenCalledTimes(1);
    expect(h.releasePurgingToDeleted).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(202);
  });

  it('does NOT release on a successful enqueue', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res);

    expect(h.releasePurgingToDeleted).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(202);
  });

  it('does NOT enqueue when the claim is lost, so a refused purge leaves no orphan message', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    h.acceptDataLakePurge.mockRejectedValue(new Error('Data lake must be soft-deleted before cleanup'));
    const { res } = makeRes();
    await expect(
      (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res)
    ).rejects.toThrow(/soft-deleted/i);
    // The callback threw, so the transaction rolled the claim back; the release is keyed to our own
    // claim id, so it cannot undo a concurrent purge that won it.
    expectReleasedOwnClaim();

    expect(h.sendToQueue).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(202);
  });

  it('rejects with 403 and does not enqueue when a non-owner requests cleanup', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'someone-else' });
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(h.sendToQueue).not.toHaveBeenCalled();
    expect(h.acceptDataLakePurge).not.toHaveBeenCalled();
  });

  it('rejects with 400 and does not enqueue when the lake is not soft-deleted', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'active', createdByUserId: 'u1' });
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('refuses a second purge of a purging lake with a permanent message, not the generic one (#1744)', async () => {
    // The generic 'must be soft-deleted' reads as a transient state problem, which is wrong here for
    // the same reason it was wrong on restore: this purge is already accepted and irreversible. The
    // claim would refuse it anyway, but the caller deserves to know WHY.
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'purging', createdByUserId: 'u1' });
    const { res, json } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ error: 'This data lake is already being permanently deleted' });
    expect(h.acceptDataLakePurge).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('now delegates to canManageLake, so a blank-identity lake is rejected rather than granted (#1153)', async () => {
    h.toAccessContext.mockResolvedValueOnce({ userId: '', isAdmin: false });
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: '' });
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res);

    expect(h.canManageLake).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });
});

// Only self-host OpenSearch needs this port wired (see ports.ts) - Atlas's index lives on the
// FabFileChunk collection itself, so it needs no separate removal.
describe('POST /api/data-lakes/[id]/lifecycle - retrievalIndex wiring (archive/delete)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeWritable.mockReturnValue(undefined);
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'active', createdByUserId: 'u1' });
    h.archiveDataLake.mockResolvedValue({ id: 'lake1', status: 'archived' });
    h.deleteDataLake.mockResolvedValue({ id: 'lake1', status: 'deleted' });
    h.unarchiveDataLake.mockResolvedValue({ restoredCount: 0, skippedDuplicates: 0 });
    h.restoreDeletedDataLake.mockResolvedValue({ restoredCount: 0, skippedDuplicates: 0 });
    h.promoteDataLake.mockResolvedValue({ id: 'lake1', status: 'active' });
    h.demoteDataLake.mockResolvedValue({ id: 'lake1', status: 'draft' });
  });

  // The audit repos are wired through one shared helper (lakeConfigAuditDb) precisely so the four
  // lake routes cannot drift into wiring three and forgetting the fourth. The service types now make
  // the event repo required, so a route that dropped it fails to COMPILE - this pins the other half,
  // `adminSettings`, which stays optional (the retention read is best-effort) and would otherwise go
  // missing silently, leaving every event on the floor default.
  it.each([
    ['archive', 'archiveDataLake'],
    ['unarchive', 'unarchiveDataLake'],
    ['restore', 'restoreDeletedDataLake'],
    ['delete', 'deleteDataLake'],
    ['promote', 'promoteDataLake'],
    ['demote', 'demoteDataLake'],
  ])('%s wires the config-audit repositories into the service', async (action, serviceName) => {
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);

    expect(h[serviceName as keyof typeof h]).toHaveBeenCalledWith(
      expect.anything(),
      'lake1',
      expect.objectContaining({
        db: expect.objectContaining({
          lakeConfigChangeEvents: expect.anything(),
          adminSettings: expect.anything(),
        }),
      })
    );
  });

  it.each([
    ['archive', 'archiveDataLake', { id: 'lake1', status: 'archived' }],
    ['unarchive', 'unarchiveDataLake', { restoredCount: 2, skippedDuplicates: 1 }],
    ['restore', 'restoreDeletedDataLake', { restoredCount: 3, skippedDuplicates: 0 }],
    ['delete', 'deleteDataLake', { id: 'lake1', status: 'deleted' }],
    ['promote', 'promoteDataLake', { id: 'lake1', status: 'active' }],
    ['demote', 'demoteDataLake', { id: 'lake1', status: 'draft' }],
  ])(
    '%s returns its result through the response schema, stripping undeclared keys',
    async (action, serviceName, body) => {
      h[serviceName as 'archiveDataLake'].mockResolvedValue({
        ...body,
        _id: 'raw-object-id',
        __v: 1,
        notInSchema: 'x',
      });
      const { res, json } = makeRes();
      await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);

      expect(json).toHaveBeenCalledWith(body);
    }
  );

  it('archive passes retrievalIndex: undefined when self-host OpenSearch is off', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(false);
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'archive' }), res);

    expect(h.openSearchRetrievalIndex).not.toHaveBeenCalled();
    expect(h.archiveDataLake).toHaveBeenCalledWith(
      expect.anything(),
      'lake1',
      expect.objectContaining({ retrievalIndex: undefined })
    );
  });

  it('archive wires a real retrievalIndex when self-host OpenSearch is on', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'archive' }), res);

    expect(h.openSearchRetrievalIndex).toHaveBeenCalled();
    expect(h.archiveDataLake).toHaveBeenCalledWith(
      expect.anything(),
      'lake1',
      expect.objectContaining({ retrievalIndex: expect.objectContaining({ removeForDataLake: expect.anything() }) })
    );
  });

  it('delete passes retrievalIndex: undefined when self-host OpenSearch is off', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(false);
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'delete' }), res);

    expect(h.openSearchRetrievalIndex).not.toHaveBeenCalled();
    expect(h.deleteDataLake).toHaveBeenCalledWith(
      expect.anything(),
      'lake1',
      expect.objectContaining({ retrievalIndex: undefined })
    );
  });

  it('delete wires a real retrievalIndex when self-host OpenSearch is on', async () => {
    h.selfHostOpenSearchEnabled.mockReturnValue(true);
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'delete' }), res);

    expect(h.openSearchRetrievalIndex).toHaveBeenCalled();
    expect(h.deleteDataLake).toHaveBeenCalledWith(
      expect.anything(),
      'lake1',
      expect.objectContaining({ retrievalIndex: expect.objectContaining({ removeForDataLake: expect.anything() }) })
    );
  });

  // Pins the IDENTITY of the object, not merely that something truthy rides along: a door that
  // wired an unrelated stub (or a fresh `{}`) would still pass a shape-only assertion while
  // leaving bestEffortIndexRemove's residency-confirm clear pointed at nothing real. archive/delete
  // are the two doors on this route that carry the retrieval index; unarchive/restore have no
  // removal step to clear a confirm for.
  it.each([
    ['archive', 'archiveDataLake'],
    ['delete', 'deleteDataLake'],
  ])('%s wires the real fabFileChunkRepository into db.fabFileChunks', async (action, serviceName) => {
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);

    // toHaveBeenCalledWith(expect.objectContaining(...)) is a deep-equality check, not identity: a
    // spread copy of fabFileChunkRepository would still pass. Pull the actual argument and use .toBe.
    const call = h[serviceName as keyof typeof h].mock.calls[0][2] as Record<string, unknown>;
    expect((call.db as Record<string, unknown>).fabFileChunks).toBe(fabFileChunkRepository);
  });

  // Unwired, an archived/deleted lake's Drive connection keeps polling forever - see
  // disableDriveConnectionForLake's own doc. Assert the wiring, not just that the key is present:
  // a port passed but never invoking the real function is the same gap as an unwired one.
  it.each([
    ['archive', 'archiveDataLake', 'disableDriveConnection', 'disableDriveConnectionForLake'],
    ['delete', 'deleteDataLake', 'disableDriveConnection', 'disableDriveConnectionForLake'],
    ['unarchive', 'unarchiveDataLake', 'enableDriveConnection', 'enableDriveConnectionForLake'],
    ['restore', 'restoreDeletedDataLake', 'enableDriveConnection', 'enableDriveConnectionForLake'],
  ] as const)('%s wires the Drive connection %s port', async (action, serviceName, portKey, portName) => {
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);

    // Indexed by the expected KEY, not `disable ?? enable`: a port wired under the other key would
    // satisfy the fallback while the service it was handed never calls it.
    const call = h[serviceName].mock.calls[0][2] as Record<string, unknown>;
    const port = call[portKey] as (args: { dataLakeId: string }) => Promise<void>;
    await port({ dataLakeId: 'lake1' });
    expect(h[portName]).toHaveBeenCalledWith('lake1');
  });

  it.each([
    ['archive', 'archiveDataLake', 'disableGitHubConnection', 'disableGitHubConnectionForLake'],
    ['delete', 'deleteDataLake', 'disableGitHubConnection', 'disableGitHubConnectionForLake'],
    ['unarchive', 'unarchiveDataLake', 'enableGitHubConnection', 'enableGitHubConnectionForLake'],
    ['restore', 'restoreDeletedDataLake', 'enableGitHubConnection', 'enableGitHubConnectionForLake'],
  ] as const)('%s wires the GitHub connection %s port', async (action, serviceName, portKey, portName) => {
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);
    const call = h[serviceName].mock.calls[0][2] as Record<string, unknown>;
    const port = call[portKey] as (args: { dataLakeId: string }) => Promise<void>;
    await port({ dataLakeId: 'lake1' });
    expect(h[portName]).toHaveBeenCalledWith('lake1');
  });
});

describe('POST /api/data-lakes/[id]/lifecycle - paid-plan gate on connector re-enable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeWritable.mockReturnValue(undefined);
    h.assertLakeAccessById.mockResolvedValue({
      id: 'lake1',
      status: 'archived',
      createdByUserId: 'u1',
      organizationId: 'orgA',
    });
    h.unarchiveDataLake.mockResolvedValue({ restoredCount: 0, skippedDuplicates: 0 });
    h.restoreDeletedDataLake.mockResolvedValue({ restoredCount: 0, skippedDuplicates: 0 });
  });

  it.each([
    ['unarchive', 'unarchiveDataLake'],
    ['restore', 'restoreDeletedDataLake'],
  ] as const)(
    '%s brings the lake back with its connectors paused when the caller is not entitled',
    async (action, serviceName) => {
      h.isLakePlanAllowed.mockResolvedValueOnce(false);
      const { res } = makeRes();
      await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);

      expect(h.isLakePlanAllowed).toHaveBeenCalledWith(expect.anything(), 'orgA');
      const call = h[serviceName].mock.calls[0][2] as Record<string, unknown>;
      expect(call.enableDriveConnection).toBeUndefined();
      expect(call.enableGitHubConnection).toBeUndefined();
    }
  );

  it.each([
    ['unarchive', 'unarchiveDataLake'],
    ['restore', 'restoreDeletedDataLake'],
  ] as const)('%s still succeeds with connectors paused when the plan check throws', async (action, serviceName) => {
    h.isLakePlanAllowed.mockRejectedValueOnce(new Error('settings read failed'));
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);

    expect(h.loggerWarn).toHaveBeenCalled();
    expect(h.loggerInfo).toHaveBeenCalled();
    const call = h[serviceName].mock.calls[0][2] as Record<string, unknown>;
    expect(call.enableDriveConnection).toBeUndefined();
    expect(call.enableGitHubConnection).toBeUndefined();
  });

  it.each([
    ['unarchive', 'unarchiveDataLake'],
    ['restore', 'restoreDeletedDataLake'],
  ] as const)('%s re-enables the connectors when the caller is entitled', async (action, serviceName) => {
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);

    const call = h[serviceName].mock.calls[0][2] as Record<string, unknown>;
    expect(call.enableDriveConnection).toEqual(expect.any(Function));
    expect(call.enableGitHubConnection).toEqual(expect.any(Function));
  });
});

describe('POST /api/data-lakes/[id]/lifecycle - id-only resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeWritable.mockReturnValue(undefined);
  });

  // The slug-capable gate would let a retried delete-by-slug resolve the NEXT lake sharing the slug
  // once the first is deleted, and soft-delete that one. The id-only gate is the whole fix.
  it('resolves the lake through the id-only gate and refuses before any service runs', async () => {
    h.assertLakeAccessById.mockRejectedValue(new Error('This action needs the data lake id; a slug is not accepted'));
    const { res } = makeRes();
    await expect(
      (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'delete' }), res)
    ).rejects.toThrow(/needs the data lake id/);

    expect(h.assertLakeAccessById).toHaveBeenCalledWith('lake1', expect.anything(), expect.anything());
    expect(h.deleteDataLake).not.toHaveBeenCalled();
  });
});

describe('POST /api/data-lakes/[id]/lifecycle - db.users wiring (delete/restore/unarchive)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeWritable.mockReturnValue(undefined);
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'active', createdByUserId: 'u1' });
    h.deleteDataLake.mockResolvedValue({ id: 'lake1', status: 'deleted' });
    h.unarchiveDataLake.mockResolvedValue({ restoredCount: 0, skippedDuplicates: 0 });
    h.restoreDeletedDataLake.mockResolvedValue({ restoredCount: 0, skippedDuplicates: 0 });
  });

  // Same identity pin as the db.fabFileChunks test: a stub wired into db.users would still pass a
  // shape check while the owner's storage counter never moves. Archive doesn't touch storage.
  it.each([
    ['delete', 'deleteDataLake'],
    ['restore', 'restoreDeletedDataLake'],
    ['unarchive', 'unarchiveDataLake'],
  ] as const)('%s wires the real userRepository into db.users', async (action, serviceName) => {
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);

    // toHaveBeenCalledWith(expect.objectContaining(...)) is a deep-equality check, not identity: a
    // spread copy of userRepository would still pass. Pull the actual argument and use .toBe.
    const call = h[serviceName].mock.calls[0][2] as Record<string, unknown>;
    expect((call.db as Record<string, unknown>).users).toBe(userRepository);
  });
});

describe('POST /api/data-lakes/[id]/lifecycle - transaction scope (promote/demote/cleanup)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.inTransaction.length = 0;
    h.assertLakeWritable.mockReturnValue(undefined);
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'active', createdByUserId: 'u1' });
    h.archiveDataLake.mockResolvedValue({ archivedCount: 0 });
  });

  // The services gate internally, so wrapping the call puts their grant read inside the transaction
  // that also writes the lake doc - the collision a concurrent grant revoke serializes against.
  it.each([
    ['promote', 'promoteDataLake'],
    ['demote', 'demoteDataLake'],
  ] as const)('%s runs the service inside a transaction', async (action, serviceName) => {
    h[serviceName].mockImplementation(async () => {
      h.inTransaction.push('service');
      return { id: 'lake1' };
    });
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action }), res);

    expect(h.inTransaction).toEqual(['enter', 'service', 'exit']);
  });

  it('cleanup claims the purge inside a transaction and enqueues only after it commits', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: 'lake1', status: 'deleted', createdByUserId: 'u1' });
    h.acceptDataLakePurge.mockImplementation(async () => void h.inTransaction.push('claim'));
    h.sendToQueue.mockImplementation(async () => void h.inTransaction.push('enqueue'));
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'cleanup' }), res);

    expect(h.inTransaction).toEqual(['enter', 'claim', 'exit', 'enqueue']);
  });

  it('leaves the long cascades (archive) outside a transaction', async () => {
    const { res } = makeRes();
    await (handler as (req: unknown, res: unknown) => Promise<void>)(req({ action: 'archive' }), res);

    expect(h.archiveDataLake).toHaveBeenCalled();
    expect(h.inTransaction).toEqual([]);
  });
});
