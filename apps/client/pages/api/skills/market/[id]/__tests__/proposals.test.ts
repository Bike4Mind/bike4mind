import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({ propose: vi.fn(), list: vi.fn(), rateLimits: vi.fn(() => []) }));

vi.mock('@client/server/middlewares/baseApi', () => ({
  baseApi: () => {
    const handlers: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const fn = (async (req: { method: string }, res: unknown) => handlers[req.method](req, res)) as ((
      req: unknown,
      res: unknown
    ) => unknown) &
      Record<string, (h: unknown) => unknown>;
    fn.get = (handler: unknown) => ((handlers.GET = handler as never), fn);
    fn.post = (handler: unknown) => ((handlers.POST = handler as never), fn);
    fn.use = () => fn;
    return fn;
  },
}));
vi.mock('@bike4mind/server-utils/skillMarket/market', () => ({ submitRateLimits: h.rateLimits }));
vi.mock('@server/skillMarket/proposals', () => ({ proposeUpdate: h.propose, listListingProposals: h.list }));

import handler from '@pages/api/skills/market/[id]/proposals';

const call = async (method: 'GET' | 'POST', id: string, body?: object) => {
  const { req, res } = createMocks({ method, query: { id }, body });
  (req as unknown as { user: object }).user = { id: 'u1' };
  (req as unknown as { logger: object }).logger = {};
  await (handler as unknown as (a: unknown, b: unknown) => Promise<unknown>)(req, res);
  return res;
};

beforeEach(() => vi.clearAllMocks());

describe('POST /api/skills/market/[id]/proposals', () => {
  it('answers 201 for a new proposal', async () => {
    h.propose.mockResolvedValue({ proposal: { id: 'p1' }, created: true });
    const res = await call('POST', 'l1', { skillId: 's1', note: ' tighter ' });
    expect(h.propose).toHaveBeenCalledWith({ id: 'u1' }, 'l1', { skillId: 's1', note: 'tighter' });
    expect(res._getStatusCode()).toBe(201);
    expect(res._getJSONData()).toEqual({ proposal: { id: 'p1' } });
  });

  it('answers 200 when it replaces an open proposal', async () => {
    h.propose.mockResolvedValue({ proposal: { id: 'p1' }, created: false });
    expect((await call('POST', 'l1', { skillId: 's1' })).statusCode).toBe(200);
  });

  it('rejects a body without a skill id', async () => {
    await expect(call('POST', 'l1', { note: 'x' })).rejects.toThrow();
    expect(h.propose).not.toHaveBeenCalled();
  });

  it('lets a refusal from the shared logic propagate', async () => {
    h.propose.mockRejectedValue(Object.assign(new Error('Public listings do not take proposals'), { statusCode: 403 }));
    await expect(call('POST', 'l1', { skillId: 's1' })).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('GET /api/skills/market/[id]/proposals', () => {
  it('lists the proposals the caller may see', async () => {
    h.list.mockResolvedValue([{ id: 'p1' }]);
    const res = await call('GET', 'l1');
    expect(h.list).toHaveBeenCalledWith({ id: 'u1' }, 'l1');
    expect(res._getJSONData()).toEqual({ data: [{ id: 'p1' }] });
  });
});
