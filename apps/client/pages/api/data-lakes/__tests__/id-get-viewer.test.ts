import { describe, it, expect, vi, beforeEach } from 'vitest';

// Real describeLakeForViewer behind a stubbed read gate: these pin what the lake page reads from
// GET /api/data-lakes/[id] and that it matches the list route's labels for the same caller.
const h = vi.hoisted(() => ({
  assertLakeAccess: vi.fn(),
  loadActiveLakeGrants: vi.fn(),
  toAccessContext: vi.fn(),
  computeDataLakeStats: vi.fn(),
  countPendingByLakes: vi.fn(),
  resolveLakeAccessReasonCaller: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'GET']?.(req, res), {
      use: () => chain,
      get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.GET = fns[fns.length - 1]), chain),
      put: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.PUT = fns[fns.length - 1]), chain),
      delete: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.DELETE = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: {},
  // The config-audit repos this route wires (see lakeConfigAuditDb). Stubbed rather than
  // omitted because the mock replaces the whole module: a missing export is an import-time
  // failure, not a silent undefined.
  lakeConfigChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  adminSettingsRepository: {
    findBySettingNames: vi.fn().mockResolvedValue([]),
    findAll: vi.fn().mockResolvedValue([]),
  },
  dataLakeBatchRepository: {},
  dataLakeProposalRepository: { countPendingByLakes: h.countPendingByLakes },
  fabFileRepository: { computeDataLakeStats: h.computeDataLakeStats },
  dataLakeAccessGrantRepository: {
    listByLake: vi.fn().mockResolvedValue([]),
    listActiveByLakes: vi.fn().mockResolvedValue([]),
    listByPrincipal: vi.fn().mockResolvedValue([]),
    findGrant: vi.fn().mockResolvedValue(null),
    upsertGrant: vi.fn().mockResolvedValue({}),
    removeGrant: vi.fn().mockResolvedValue(true),
    removeAllForLake: vi.fn().mockResolvedValue(0),
  },
  // The GET read gate reads the EnforceLakeReadGrants cutover flag (#1673) via assertLakeAccess.
  // Stubbed FALSE (not defaulted - the setting ships on) to keep these redaction tests on the
  // legacy report-only path, which is what they were written against.
  adminSettingsRepository: { getSettingsValue: vi.fn().mockResolvedValue(false) },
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
vi.mock('@server/dataLakes/resolveLakeAccessReasonCaller', () => ({
  resolveLakeAccessReasonCaller: h.resolveLakeAccessReasonCaller,
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@bike4mind/services', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    dataLakeService: {
      ...actual.dataLakeService,
      assertLakeAccess: h.assertLakeAccess,
      loadActiveLakeGrants: h.loadActiveLakeGrants,
    },
  };
});

import handler from '../[id]';

const ownedLake = {
  id: 'lake1',
  slug: 'lake1',
  name: 'Lake',
  fileTagPrefix: 'lk:',
  datalakeTag: 'datalake:lake1',
  createdByUserId: 'owner',
  status: 'active',
  isPublic: true,
};

const reasonCaller = (followed: string[] | undefined) => ({
  caller: {
    organizationIds: [],
    userTags: [],
    entitlementKeys: [],
    grantedLakeIds: [],
    orgGrantedLakes: {},
    followedLakeIds: new Set(followed ?? []),
  },
  followedLakeIds: followed,
});

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const run = async (userId: string, isAdmin = false) => {
  h.toAccessContext.mockResolvedValue({ userId, isAdmin, userTags: [] });
  const { res, json } = makeRes();
  await (handler as (req: unknown, res: unknown) => Promise<void>)({ method: 'GET', query: { id: 'lake1' } }, res);
  return json.mock.calls[0][0];
};

describe('GET /api/data-lakes/[id] - viewer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assertLakeAccess.mockResolvedValue(ownedLake);
    h.loadActiveLakeGrants.mockResolvedValue([]);
    h.countPendingByLakes.mockResolvedValue({ lake1: 2 });
    h.resolveLakeAccessReasonCaller.mockResolvedValue(reasonCaller([]));
  });

  it('gives the owner manage rights, the pending count and the owner reason', async () => {
    const body = await run('owner');
    expect(body.viewer).toEqual({
      canManage: true,
      canManageSettings: true,
      canRebuild: true,
      isOwn: true,
      pendingProposalCount: 2,
      accessReason: 'owner',
      isFollowed: false,
    });
  });

  it('gives a curator via grant manage rights as manager', async () => {
    h.loadActiveLakeGrants.mockResolvedValue([{ principalType: 'user', principalId: 'cara', role: 'curator' }]);
    const body = await run('cara');
    expect(body.viewer).toMatchObject({
      canManage: true,
      isOwn: false,
      pendingProposalCount: 2,
      accessReason: 'manager',
    });
  });

  it('labels a followed public lake for its reader, without a pending count or a proposals read', async () => {
    h.resolveLakeAccessReasonCaller.mockResolvedValue(reasonCaller(['lake1']));
    const body = await run('rob');
    expect(body.viewer).toEqual({
      canManage: false,
      canManageSettings: false,
      canRebuild: false,
      isOwn: false,
      accessReason: 'followed',
      isFollowed: true,
    });
    expect('pendingProposalCount' in body.viewer).toBe(false);
    expect(h.countPendingByLakes).not.toHaveBeenCalled();
  });

  it('labels an unfollowed public lake public, and omits isFollowed while follow is off', async () => {
    expect((await run('rob')).viewer).toMatchObject({ accessReason: 'public', isFollowed: false });
    h.resolveLakeAccessReasonCaller.mockResolvedValue(reasonCaller(undefined));
    const body = await run('rob');
    expect(body.viewer.accessReason).toBe('public');
    expect('isFollowed' in body.viewer).toBe(false);
  });

  it('gives a platform admin manage rights and no access reason, as the admin list does', async () => {
    const body = await run('root', true);
    expect(body.viewer).toEqual({
      canManage: true,
      canManageSettings: true,
      canRebuild: true,
      isOwn: false,
      pendingProposalCount: 2,
    });
    expect(h.resolveLakeAccessReasonCaller).not.toHaveBeenCalled();
  });

  it('returns an archived lake to its owner', async () => {
    h.assertLakeAccess.mockResolvedValue({ ...ownedLake, status: 'archived' });
    const body = await run('owner');
    expect(body.status).toBe('archived');
    expect(body.viewer.canManage).toBe(true);
  });
});
