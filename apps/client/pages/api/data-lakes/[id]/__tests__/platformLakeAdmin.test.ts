import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  assertLakeAccessById: vi.fn(),
  assertLakeWritable: vi.fn(),
  setPlatformLakeAccess: vi.fn(),
  setPlatformLakeRelease: vi.fn(),
  setPlatformLakeBudget: vi.fn(),
  toAccessContext: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/auth/sideAppRefusal', () => ({ recordSideAppRefusal: vi.fn() }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'POST']?.(req, res), {
      use: () => chain,
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
      put: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.PUT = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    assertLakeAccessById: h.assertLakeAccessById,
    assertLakeWritable: h.assertLakeWritable,
    setPlatformLakeAccess: h.setPlatformLakeAccess,
    setPlatformLakeRelease: h.setPlatformLakeRelease,
    setPlatformLakeBudget: h.setPlatformLakeBudget,
  },
}));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async (fn: () => unknown) => fn(),
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  lakeConfigChangeEventRepository: { record: vi.fn() },
  lakeMembershipChangeEventRepository: { record: vi.fn() },
  adminSettingsRepository: { findBySettingNames: vi.fn(), findAll: vi.fn() },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async () => {
  const root = await import('@bike4mind/database');
  return { adminSettingsRepository: root.adminSettingsRepository };
});
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async () => {
  const root = await import('@bike4mind/database');
  return { lakeConfigChangeEventRepository: root.lakeConfigChangeEventRepository };
});
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));

import access from '../platform-access';
import release from '../release';
import budget from '../platform-budget';

const lakeDoc = { id: 'lake1', ownerKind: 'platform', status: 'active' };
const req = (method: string, body: unknown) =>
  ({ method, query: { id: 'lake1' }, body, user: { id: 'u1' }, logger: { warn: vi.fn(), error: vi.fn() } }) as never;
const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const call = (handler: unknown, r: unknown, res: unknown) =>
  (handler as (a: unknown, b: unknown) => Promise<unknown>)(r, res);

const routes = [
  {
    name: 'platform-access',
    handler: access,
    method: 'POST',
    body: { requiredUserTag: 't' },
    svc: h.setPlatformLakeAccess,
  },
  { name: 'release', handler: release, method: 'POST', body: { released: true }, svc: h.setPlatformLakeRelease },
  {
    name: 'platform-budget',
    handler: budget,
    method: 'PUT',
    body: { researchBudgetMonthlyUsd: 5 },
    svc: h.setPlatformLakeBudget,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  h.assertLakeAccessById.mockResolvedValue(lakeDoc);
  h.toAccessContext.mockResolvedValue({ userId: 'u1', isAdmin: true });
  for (const r of routes) r.svc.mockResolvedValue(lakeDoc);
});

describe.each(routes)('$name route', ({ handler, method, body, svc }) => {
  it('refuses a non-admin with 403 before loading the lake or calling the service', async () => {
    h.toAccessContext.mockResolvedValue({ userId: 'u1', isAdmin: false });
    await expect(call(handler, req(method, body), makeRes().res)).rejects.toMatchObject({ statusCode: 403 });
    expect(h.assertLakeAccessById).not.toHaveBeenCalled();
    expect(svc).not.toHaveBeenCalled();
  });

  it('calls the service for an admin and responds with the lake', async () => {
    const { res, json } = makeRes();
    await call(handler, req(method, body), res);
    expect(svc).toHaveBeenCalledWith(
      expect.objectContaining({ isAdmin: true }),
      'lake1',
      expect.anything(),
      expect.anything()
    );
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ id: 'lake1' }));
  });

  it('rejects an invalid body without calling the service', async () => {
    await expect(call(handler, req(method, { nope: 1 }), makeRes().res)).rejects.toBeDefined();
    expect(svc).not.toHaveBeenCalled();
  });
});

describe('route body details', () => {
  it('passes the released flag and the budget value through', async () => {
    await call(release, req('POST', { released: false }), makeRes().res);
    expect(h.setPlatformLakeRelease.mock.calls[0][2]).toBe(false);
    await call(budget, req('PUT', { researchBudgetMonthlyUsd: null }), makeRes().res);
    expect(h.setPlatformLakeBudget.mock.calls[0][2]).toBeNull();
  });

  it('rejects a negative budget', async () => {
    await expect(call(budget, req('PUT', { researchBudgetMonthlyUsd: -1 }), makeRes().res)).rejects.toBeDefined();
  });
});
