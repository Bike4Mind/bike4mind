// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * POST /api/data-lakes with ownerKind 'platform': refused for a non-admin, and for an admin the
 * route hands the service the decision through its options argument.
 */

const h = vi.hoisted(() => ({
  captured: {} as { post?: (req: unknown, res: unknown) => Promise<unknown> },
  createDataLake: vi.fn(),
  assertLakePlanAllowed: vi.fn(),
  toAccessContext: vi.fn(),
}));

// The plan gate has its own tests (server/entitlements/lakePlanGate.test.ts).
vi.mock('@server/entitlements/lakePlanGate', () => ({ assertLakePlanAllowed: h.assertLakePlanAllowed }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = () => chain;
    chain.post = (fn: (req: unknown, res: unknown) => Promise<unknown>) => {
      h.captured.post = fn;
      return chain;
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeScopes', () => ({
  DATA_LAKE_READ_SCOPES: [],
  assertDataLakeWriteScope: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@server/dataLakes/resolveLakeListRetrievalScope', () => ({ resolveLakeListRetrievalScope: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/resolveActiveOrg', () => ({
  resolveActiveOrg: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/server-utils/dataLakes/lakeConfigAuditDb', () => ({ lakeConfigAuditDb: {} }));
vi.mock('@bike4mind/services/dataLakeService/createDataLake', async importOriginal => {
  const root = await import('@bike4mind/services');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    createDataLake: root.dataLakeService.createDataLake,
  };
});
vi.mock('@bike4mind/database/models/ai/DataLakeModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    dataLakeRepository: root.dataLakeRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    dataLakeAccessGrantRepository: root.dataLakeAccessGrantRepository,
  };
});
vi.mock('@bike4mind/database', () => ({ dataLakeRepository: {}, dataLakeAccessGrantRepository: {} }));
vi.mock('@bike4mind/services', () => ({ dataLakeService: { createDataLake: h.createDataLake } }));

import '../index';

const makeRes = () => ({ json: vi.fn(), status: vi.fn().mockReturnThis() });
const post = (body: Record<string, unknown>) =>
  h.captured.post!(
    { user: { id: 'admin-1' }, body: { name: 'Lake', slug: 'lake', fileTagPrefix: 'lk:', ...body }, logger: console },
    makeRes()
  );

beforeEach(() => {
  h.createDataLake.mockReset().mockResolvedValue({ id: 'lake-1' });
  h.assertLakePlanAllowed.mockReset().mockResolvedValue(undefined);
  h.toAccessContext.mockReset();
});

describe('POST /api/data-lakes - platform lake', () => {
  it('refuses a non-admin with 403 and creates nothing', async () => {
    h.toAccessContext.mockResolvedValue({ isAdmin: false });
    await expect(post({ ownerKind: 'platform' })).rejects.toMatchObject({ statusCode: 403 });
    expect(h.createDataLake).not.toHaveBeenCalled();
  });

  it('passes ownerKind and isAdmin to the service for an admin', async () => {
    h.toAccessContext.mockResolvedValue({ isAdmin: true });
    await post({ ownerKind: 'platform' });
    expect(h.createDataLake.mock.calls[0][5]).toEqual({ isAdmin: true, ownerKind: 'platform' });
  });

  it('leaves ownerKind out for an ordinary create, even by an admin', async () => {
    h.toAccessContext.mockResolvedValue({ isAdmin: true });
    await post({});
    expect(h.createDataLake.mock.calls[0][5]).toEqual({ isAdmin: true });
  });
});
