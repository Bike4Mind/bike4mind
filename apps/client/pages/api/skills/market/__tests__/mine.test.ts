import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({ mine: vi.fn(), maintained: vi.fn(), adminAudience: vi.fn(), counts: vi.fn() }));

vi.mock('@client/server/middlewares/baseApi', () => ({
  baseApi: () => {
    const handlers: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const fn = (async (req: { method: string }, res: unknown) => handlers[req.method](req, res)) as ((
      req: unknown,
      res: unknown
    ) => unknown) &
      Record<string, (h: unknown) => unknown>;
    fn.get = (handler: unknown) => ((handlers.GET = handler as never), fn);
    return fn;
  },
}));
vi.mock('@bike4mind/server-utils/skillMarket/market', () => ({
  adminAudienceIdsFor: h.adminAudience,
  serializeListing: (listing: { id: string }) => ({ id: listing.id }),
}));
vi.mock('@server/skillMarket/author', () => ({
  listMyListings: h.mine,
  listMaintainedListings: h.maintained,
}));

vi.mock('@server/skillMarket/proposals', () => ({ openProposalCounts: h.counts }));

import handler from '@pages/api/skills/market/mine';

const call = async (userId: string) => {
  const { req, res } = createMocks({ method: 'GET' });
  (req as unknown as { user: object }).user = { id: userId };
  await (handler as unknown as (a: unknown, b: unknown) => Promise<unknown>)(req, res);
  return res._getJSONData() as { data: unknown[]; maintaining: unknown[] };
};

beforeEach(() => {
  vi.clearAllMocks();
  h.adminAudience.mockResolvedValue({ orgIds: ['o1'], spaceIds: ['s1'] });
  h.counts.mockResolvedValue(new Map());
});

describe('GET /api/skills/market/mine', () => {
  it('returns the caller listings and the ones they only maintain, each with its versions', async () => {
    h.mine.mockResolvedValue({ listings: [{ listing: { id: 'own' }, versions: [{ id: 'v1' }] }] });
    h.maintained.mockResolvedValue([{ listing: { id: 'shared' }, versions: [{ id: 'v9', submittedByName: 'Dana' }] }]);
    expect(await call('u1')).toEqual({
      data: [{ id: 'own', versions: [{ id: 'v1' }], openProposals: 0 }],
      maintaining: [{ id: 'shared', versions: [{ id: 'v9', submittedByName: 'Dana' }], openProposals: 0 }],
    });
    expect(h.maintained).toHaveBeenCalledWith('u1', { orgIds: ['o1'], spaceIds: ['s1'] }, 100);
  });

  it('adds the open proposal count to each listing', async () => {
    h.mine.mockResolvedValue({ listings: [{ listing: { id: 'own' }, versions: [] }] });
    h.maintained.mockResolvedValue([{ listing: { id: 'shared' }, versions: [] }]);
    h.counts.mockResolvedValue(new Map([['shared', 2]]));
    const body = await call('u1');
    expect(h.counts).toHaveBeenCalledWith(['own', 'shared']);
    expect(body.data).toMatchObject([{ id: 'own', openProposals: 0 }]);
    expect(body.maintaining).toMatchObject([{ id: 'shared', openProposals: 2 }]);
  });

  it('returns an empty maintaining list for a user who administers nothing', async () => {
    h.mine.mockResolvedValue({ listings: [] });
    h.maintained.mockResolvedValue([]);
    expect(await call('u1')).toEqual({ data: [], maintaining: [] });
  });
});
