import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({ queue: vi.fn(), adminAudience: vi.fn() }));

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
vi.mock('@bike4mind/server-utils/skillMarket/market', () => ({ adminAudienceIdsFor: h.adminAudience }));
vi.mock('@server/skillMarket/proposals', () => ({ listProposalQueue: h.queue }));

import handler from '@pages/api/skills/market/proposal-queue';

beforeEach(() => vi.clearAllMocks());

describe('GET /api/skills/market/proposal-queue', () => {
  it('lists the proposals on listings the caller can decide', async () => {
    h.adminAudience.mockResolvedValue({ orgIds: ['o1'], spaceIds: [] });
    h.queue.mockResolvedValue([{ proposal: { id: 'p1' } }]);
    const { req, res } = createMocks({ method: 'GET' });
    (req as unknown as { user: object }).user = { id: 'u1' };
    await (handler as unknown as (a: unknown, b: unknown) => Promise<unknown>)(req, res);
    expect(h.queue).toHaveBeenCalledWith({ id: 'u1' }, { orgIds: ['o1'], spaceIds: [] });
    expect(res._getJSONData()).toEqual({ data: [{ proposal: { id: 'p1' } }] });
  });
});
