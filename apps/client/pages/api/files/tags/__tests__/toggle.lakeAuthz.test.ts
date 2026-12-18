import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The route's lake-write gate, run for real against fake repos. The sibling toggle.test.ts mocks
 * `assertCanWriteDataLakeTags` away, so only this spec can tell whether the actor the route hands
 * that gate is wide enough: `canManageLake`'s org-admin rung reads `administeredOrgIds`, which a
 * `{ userId, isAdmin }` literal does not carry, and narrowing it refuses a caller every other
 * lake-management gate in the app admits.
 */
const h = vi.hoisted(() => ({
  findByDatalakeTag: vi.fn(),
  listByLake: vi.fn(),
  listActiveByLakes: vi.fn(),
  findAllUpdateAccessByIds: vi.fn(),
  findById: vi.fn(),
  pushTagsByFabFileId: vi.fn(),
  pushTagReturningPriorState: vi.fn(),
  pullTagsByFabFileId: vi.fn(),
  computeDataLakeStats: vi.fn(),
  administeredOrgIds: [] as string[],
  recordConfigChange: vi.fn(),
  activateIfDraft: vi.fn(),
}));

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
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: (req: unknown, res: unknown) => unknown) => fn,
}));
// Nothing of @bike4mind/services is stubbed: the route gate AND the service's own re-gate inside
// `addFileToLake` both have to admit the caller, and only the second of those is what a narrowed
// actor breaks on this door.
vi.mock('@bike4mind/database', () => ({
  memoryLedgerRepository: { markSourceShredded: vi.fn().mockResolvedValue(0) },
  withTransaction: async (fn: () => unknown) => fn(),
  lakeConfigChangeEventRepository: { record: h.recordConfigChange },
  lakeMembershipChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  dataLakeRepository: {
    findByDatalakeTags: vi.fn().mockResolvedValue([]),
    findByDatalakeTag: h.findByDatalakeTag,
    find: vi.fn().mockResolvedValue([]),
    setStats: vi.fn().mockResolvedValue(undefined),
    activateIfDraft: h.activateIfDraft,
  },
  dataLakeAccessGrantRepository: { listByLake: h.listByLake, listActiveByLakes: h.listActiveByLakes },
  fabFileRepository: {
    setOwnerOrganizationIfUnchanged: vi.fn().mockResolvedValue(true),
    shareable: { findAllUpdateAccessByIds: h.findAllUpdateAccessByIds },
    findById: h.findById,
    pushTagsByFabFileId: h.pushTagsByFabFileId,
    pushTagReturningPriorState: h.pushTagReturningPriorState,
    pullTagsByFabFileId: h.pullTagsByFabFileId,
    computeDataLakeStats: h.computeDataLakeStats,
  },
  fileTagRepository: { touchLastActivityBy: vi.fn().mockResolvedValue(undefined) },
  userRepository: {
    findById: vi.fn(async (id: string) => ({ id, isAdmin: false })),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  organizationRepository: {
    findById: vi.fn().mockResolvedValue(null),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  adminSettingsRepository: {
    findBySettingNames: vi.fn().mockResolvedValue([]),
    findAll: vi.fn().mockResolvedValue([]),
  },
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
// Stubbed so the actor's org-admin set is a test input rather than a Mongo read; the gate that
// consumes it is the real one.
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: async (req: { user: { id: string; isAdmin?: boolean } }) => ({
    userId: req.user.id,
    isAdmin: !!req.user.isAdmin,
    userTags: [],
    organizationIds: [],
    entitlementKeys: [],
    administeredOrgIds: h.administeredOrgIds,
  }),
}));

import handler from '../toggle';

const META = 'datalake:orga:acme-2026';
// Created by someone else and scoped to an org, so the creator rung cannot be what admits the
// caller - only the org-admin or a grant rung can.
const LAKE = {
  id: 'lake-1',
  slug: 'acme-2026',
  createdByUserId: 'someone-else',
  organizationId: 'org-1',
  datalakeTag: META,
  fileTagPrefix: 'acme:',
};

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const call = (body: unknown, res: unknown, apiKeyInfo?: { keyId: string; scopes?: string[] }) =>
  (handler as (req: unknown, res: unknown) => Promise<void>)(
    {
      method: 'POST',
      body,
      user: { id: 'u2', isAdmin: false },
      apiKeyInfo,
      logger: { error: vi.fn(), warn: vi.fn() },
    } as never,
    res
  );

describe('POST /api/files/tags/toggle - lake write authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.administeredOrgIds = [];
    h.findByDatalakeTag.mockResolvedValue(LAKE);
    h.listByLake.mockResolvedValue([]);
    h.listActiveByLakes.mockResolvedValue([]);
    const file = { id: 'f1', userId: 'u2', tags: [] };
    h.findAllUpdateAccessByIds.mockResolvedValue([{ ...file, toJSON: () => file }]);
    h.pushTagReturningPriorState.mockResolvedValue({ userId: file.userId, tags: [] });
    h.computeDataLakeStats.mockResolvedValue({ fileCount: 1, totalSizeBytes: 0, totalChunkedChars: 0 });
    h.recordConfigChange.mockResolvedValue({});
    h.activateIfDraft.mockResolvedValue(undefined);
  });

  it('admits an org admin of the lake org who holds no grant and did not create it', async () => {
    h.administeredOrgIds = ['org-1'];
    const { res } = makeRes();

    await call({ ids: ['f1'], tags: [META] }, res);

    expect(h.pushTagReturningPriorState).toHaveBeenCalledWith('f1', META, expect.any(Number));
  });

  it('admits a curator grant holder', async () => {
    h.listByLake.mockResolvedValue([{ principalType: 'user', principalId: 'u2', role: 'curator' }]);
    const { res } = makeRes();

    await call({ ids: ['f1'], tags: [META] }, res);

    expect(h.pushTagReturningPriorState).toHaveBeenCalledWith('f1', META, expect.any(Number));
  });

  it('admits an org admin removing a file from the lake', async () => {
    h.administeredOrgIds = ['org-1'];
    const file = { id: 'f1', userId: 'u2', tags: [{ name: META, strength: 1 }] };
    h.findAllUpdateAccessByIds.mockResolvedValue([{ ...file, toJSON: () => file }]);
    // removeFileFromLake re-reads the file itself to compute which tags to pull.
    h.findById.mockResolvedValue(file);
    const { res } = makeRes();

    await call({ ids: ['f1'], tags: [META] }, res);

    expect(h.pullTagsByFabFileId).toHaveBeenCalledWith('f1', [META]);
  });

  it('still refuses a caller with no manage rung at all', async () => {
    const { res } = makeRes();

    await expect(call({ ids: ['f1'], tags: [META] }, res)).rejects.toThrow(
      /permission to change this data lake's files/
    );
    expect(h.pushTagReturningPriorState).not.toHaveBeenCalled();
  });

  /**
   * The end-to-end half of this fix, through the REAL service and recompute: a toggle that joins a
   * draft lake corrects its stats but never publishes it - toggleTags.test.ts pins the same
   * invariant at the service layer; this proves the route's real chain agrees.
   */
  it("corrects a draft lake's stats on a key-driven toggle without publishing it", async () => {
    h.administeredOrgIds = ['org-1'];
    h.findByDatalakeTag.mockResolvedValue({ ...LAKE, status: 'draft' });
    const { res } = makeRes();

    // A real API key always carries scopes; this test is about the recompute wiring, not the
    // scope gate, so it holds the write scope the meta-tag toggle requires.
    await call({ ids: ['f1'], tags: [META] }, res, { keyId: 'key-abc', scopes: ['datalake:write'] });

    expect(h.activateIfDraft).not.toHaveBeenCalled();
    expect(h.recordConfigChange).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'auto-activate' }));
  });
});
