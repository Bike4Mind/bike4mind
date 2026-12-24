// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  post: null as null | ((req: unknown, res: unknown) => Promise<unknown>),
  isAdmin: true,
  transfer: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.post = (fn: typeof h.post) => ((h.post = fn), chain);
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: () => (_r: unknown, _s: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: vi.fn(async () => ({ userId: 'user-a', isAdmin: h.isAdmin, administeredOrgIds: [] })),
}));
vi.mock('@bike4mind/server-utils/dataLakes/lakeConfigAuditDb', () => ({ lakeConfigAuditDb: {} }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeMemoryRehomeDeps', () => ({ createRehomeLakeMemoryDeps: () => ({}) }));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({ lakeConfigAuditPrincipal: () => undefined }));
vi.mock('@server/utils/respond', () => ({
  respond: (res: { json: (b: unknown) => void }, _schema: unknown, data: unknown) => res.json({ data }),
}));
vi.mock('@bike4mind/services', () => ({ dataLakeService: { transferLakeToPlatform: h.transfer } }));
vi.mock('@bike4mind/database', () => ({
  withTransaction: (fn: () => unknown) => fn(),
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeGrantOfferRepository: {},
  dataLakeOwnershipOfferRepository: {},
  fabFileRepository: {},
  lakeConnectorClaimRepository: {},
  orgGitHubLakeConnectionRepository: {},
  orgGoogleDriveConnectionRepository: {},
  userRepository: {},
}));

import '../platform';

const req = (body: unknown) => ({ query: { id: 'lake1' }, body, user: { id: 'user-a' }, logger: {} });

beforeEach(() => {
  h.isAdmin = true;
  h.transfer.mockReset();
  h.transfer.mockResolvedValue({ changed: true, lake: { id: 'lake1' } });
});

describe('POST /api/data-lakes/[id]/platform', () => {
  it('refuses a non-admin with a 403 before touching the lake', async () => {
    h.isAdmin = false;
    const error = await h.post!(req({}), { json: vi.fn() }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ForbiddenError' });
    expect(h.transfer).not.toHaveBeenCalled();
  });

  it('passes the budget through for an admin', async () => {
    const res = { json: vi.fn() };
    await h.post!(req({ budgetUsd: 12 }), res);
    expect(h.transfer).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-a', isAdmin: true }),
      'lake1',
      { budgetUsd: 12 },
      expect.objectContaining({ runAtomically: expect.any(Function) })
    );
    expect(res.json).toHaveBeenCalledWith({ data: { id: 'lake1' } });
  });

  it('rejects a negative budget', async () => {
    await expect(h.post!(req({ budgetUsd: -1 }), { json: vi.fn() })).rejects.toBeDefined();
    expect(h.transfer).not.toHaveBeenCalled();
  });
});
