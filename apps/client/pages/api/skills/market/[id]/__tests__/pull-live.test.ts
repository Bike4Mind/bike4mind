import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({ pull: vi.fn() }));

vi.mock('@client/server/middlewares/baseApi', () => ({
  baseApi: () => {
    const handlers: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const fn = (async (req: { method: string }, res: unknown) => handlers[req.method](req, res)) as ((
      req: unknown,
      res: unknown
    ) => unknown) &
      Record<string, (h: unknown) => unknown>;
    fn.post = (handler: unknown) => ((handlers.POST = handler as never), fn);
    return fn;
  },
}));
vi.mock('@server/skillMarket/author', () => ({ pullLiveIntoSource: h.pull }));

import handler from '@pages/api/skills/market/[id]/pull-live';

const call = async (userId: string, id: string, body?: object) => {
  const { req, res } = createMocks({ method: 'POST', query: { id }, body });
  (req as unknown as { user: object }).user = { id: userId };
  await (handler as unknown as (a: unknown, b: unknown) => Promise<unknown>)(req, res);
  return res;
};

beforeEach(() => vi.clearAllMocks());

describe('POST /api/skills/market/[id]/pull-live', () => {
  it('pulls for the caller and returns the updated skill and version', async () => {
    h.pull.mockResolvedValue({ skill: { id: 's1', name: 'review-pr' }, version: 3 });
    const res = await call('u1', 'l1');
    expect(h.pull).toHaveBeenCalledWith('u1', 'l1', undefined);
    expect(res._getJSONData()).toEqual({ skill: { id: 's1', name: 'review-pr' }, version: 3 });
  });

  it('passes the confirmed flag through', async () => {
    h.pull.mockResolvedValue({ skill: { id: 's1', name: 'review-pr' }, version: 3 });
    await call('u1', 'l1', { confirmed: true });
    expect(h.pull).toHaveBeenCalledWith('u1', 'l1', true);
  });

  it('lets a refusal from the shared logic propagate', async () => {
    h.pull.mockRejectedValue(Object.assign(new Error('Only the author can do that'), { statusCode: 403 }));
    await expect(call('u2', 'l1')).rejects.toMatchObject({ statusCode: 403 });
  });
});
