import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  touchIfStable: vi.fn(),
  assertLakeResearchManage: vi.fn(),
  moveResearchSite: vi.fn(),
  requiredScopes: undefined as unknown,
  auth: undefined as unknown,
}));

vi.mock('@server/dataLakes/research/assertJudgeModelAllowed', () => ({ assertJudgeModelAllowed: vi.fn() }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (opts: { requiredScopes?: unknown; auth?: unknown }) => {
    h.requiredScopes = opts?.requiredScopes;
    h.auth = opts?.auth;
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'GET']?.(req, res), {
      use: () => chain,
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/services', async importOriginal => ({
  dataLakeResearchService: {
    feedFingerprintLevers: (await importOriginal<typeof import('@bike4mind/services')>()).dataLakeResearchService
      .feedFingerprintLevers,
    moveResearchSite: h.moveResearchSite,
  },
}));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async (fn: () => unknown) => fn(),
  dataLakeRepository: { touchIfStable: h.touchIfStable },
  dataLakeResearchConfigRepository: {},
  userRepository: {},
  organizationRepository: {},
  dataLakeProposalRepository: {},
  lakeConfigChangeEventRepository: {},
  lakeConfigSnapshotRepository: {},
  lakeMembershipChangeEventRepository: {},
  adminSettingsRepository: {},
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
vi.mock('@server/dataLakes/assertLakeResearchManage', () => ({
  assertLakeResearchManage: h.assertLakeResearchManage,
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: vi.fn(async () => ({ userId: 'user-1', isAdmin: false })),
}));

import handler from '../configs/[configId]/sites';

const LAKE = { id: 'lake-oid-1' };
const ACTOR = { userId: 'user-1', isAdmin: false, administeredOrgIds: [] };
const GRANTS: unknown[] = [];
const call = (body: unknown) => {
  const json = vi.fn();
  const res = { json, status: vi.fn(() => ({ json })) } as never;
  const req = { method: 'POST', query: { id: 'l', configId: 'config-1' }, body, user: { id: 'user-1' } } as never;
  return { run: () => (handler as unknown as (r: unknown, s: unknown) => Promise<void>)(req, res), json };
};

beforeEach(() => {
  vi.clearAllMocks();
  h.assertLakeResearchManage.mockResolvedValue({ lake: LAKE, actor: ACTOR, grants: GRANTS });
  h.moveResearchSite.mockResolvedValue({ id: 'config-1', name: 'Weekly sweep' });
});

describe('POST /api/data-lakes/:id/research/configs/:configId/sites', () => {
  it('is browser-only, so no api-key chain is installed', () => {
    expect(h.auth).toBe('jwtOnly');
  });

  it('moves the site after the manage gate and touches the lake', async () => {
    const { run, json } = call({ domain: 'medium.com', list: 'blocked' });

    await run();

    expect(h.moveResearchSite.mock.calls[0].slice(0, 5)).toEqual([
      'config-1',
      LAKE,
      { domain: 'medium.com', list: 'blocked' },
      ACTOR,
      GRANTS,
    ]);
    expect(h.touchIfStable).toHaveBeenCalledWith(LAKE.id);
    expect(json).toHaveBeenCalledWith({ data: expect.objectContaining({ id: 'config-1', feedStatus: null }) });
  });

  it('does not parse the body or write when the manage gate refuses', async () => {
    h.assertLakeResearchManage.mockRejectedValue(Object.assign(new Error('forbidden'), { statusCode: 403 }));
    const { run } = call({ nonsense: true });

    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
    expect(h.moveResearchSite).not.toHaveBeenCalled();
  });

  it.each([{}, { domain: '', list: 'trusted' }, { domain: 'a.com', list: 'sometimes' }, { domain: 5, list: 'none' }])(
    'rejects a bad body %j',
    async body => {
      await expect(call(body).run()).rejects.toThrow();
      expect(h.moveResearchSite).not.toHaveBeenCalled();
    }
  );
});
