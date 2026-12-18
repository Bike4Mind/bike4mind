import { describe, it, expect, vi, beforeEach } from 'vitest';

const LAKE = { id: 'lake1', datalakeTag: 'datalake:lake1', createdByUserId: 'creator-1' };

const h = vi.hoisted(() => ({
  assertLakeAccess: vi.fn(),
  resolveCanManageLake: vi.fn(),
  countDecisionsByHost: vi.fn(),
  baseApiOptions: [] as unknown[],
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.baseApiOptions.push(options);
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'GET']?.(req, res), {
      use: () => chain,
      get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.GET = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: { assertLakeAccess: h.assertLakeAccess, resolveCanManageLake: h.resolveCanManageLake },
}));
vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeProposalRepository: { countDecisionsByHost: h.countDecisionsByHost },
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: vi.fn(async () => ({ userId: 'creator-1', isAdmin: false })),
}));

import handler from '../host-counts';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const makeReq = () => ({ method: 'GET', query: { id: 'lake1' }, user: { id: 'creator-1' } }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  h.assertLakeAccess.mockResolvedValue(LAKE);
  h.resolveCanManageLake.mockResolvedValue(true);
});

describe('GET /api/data-lakes/:id/proposals/host-counts', () => {
  it('is browser-only, so no api-key chain is installed', () => {
    expect(h.baseApiOptions).toContainEqual(expect.objectContaining({ auth: 'jwtOnly' }));
  });

  it('returns the per-host counts to a manager', async () => {
    h.countDecisionsByHost.mockResolvedValue({ 'medium.com': { approved: 0, declined: 3 } });
    const { res, json } = makeRes();

    await (handler as unknown as (r: unknown, s: unknown) => Promise<void>)(makeReq(), res);

    expect(h.countDecisionsByHost).toHaveBeenCalledWith('lake1');
    expect(json).toHaveBeenCalledWith({ data: { 'medium.com': { approved: 0, declined: 3 } } });
  });

  it('refuses a caller who can read the lake but not manage it, as a 403', async () => {
    h.resolveCanManageLake.mockResolvedValue(false);
    const { res } = makeRes();

    await expect(
      (handler as unknown as (r: unknown, s: unknown) => Promise<void>)(makeReq(), res)
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(h.countDecisionsByHost).not.toHaveBeenCalled();
  });
});
