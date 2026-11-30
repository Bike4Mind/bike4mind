import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({ decide: vi.fn(), rateLimit: vi.fn() }));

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
vi.mock('@bike4mind/server-utils/skillMarket/market', () => ({ enforceSubmitRateLimits: h.rateLimit }));
vi.mock('@server/skillMarket/proposals', () => ({ decideProposal: h.decide }));

import handler from '@pages/api/skills/market/proposals/[pid]';

const call = async (method: 'GET' | 'POST', pid: string, body?: object) => {
  const { req, res } = createMocks({ method, query: { pid }, body });
  (req as unknown as { user: object }).user = { id: 'u1' };
  (req as unknown as { logger: object }).logger = {};
  await (handler as unknown as (a: unknown, b: unknown) => Promise<unknown>)(req, res);
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.decide.mockResolvedValue({ id: 'p1' });
});

describe('POST /api/skills/market/proposals/[pid]', () => {
  it('accepts under the submit rate limits, passing the overwrite confirmation', async () => {
    const res = await call('POST', 'p1', { action: 'accept', overwrite: true, contentHash: 'h1' });
    expect(h.rateLimit).toHaveBeenCalledTimes(1);
    expect(h.decide).toHaveBeenCalledWith(
      { id: 'u1' },
      'p1',
      { action: 'accept', overwrite: true, contentHash: 'h1' },
      expect.anything()
    );
    expect(res._getJSONData()).toEqual({ proposal: { id: 'p1' } });
  });

  it('declines with a trimmed note and skips the submit rate limits', async () => {
    await call('POST', 'p1', { action: 'decline', note: '  not now ', contentHash: 'h1' });
    expect(h.rateLimit).not.toHaveBeenCalled();
    expect(h.decide).toHaveBeenCalledWith(
      { id: 'u1' },
      'p1',
      { action: 'decline', note: 'not now', contentHash: 'h1' },
      expect.anything()
    );
  });

  it('refuses a decline without a note', async () => {
    await expect(call('POST', 'p1', { action: 'decline', note: '   ', contentHash: 'h1' })).rejects.toThrow();
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('withdraws without the rate limits', async () => {
    await call('POST', 'p1', { action: 'withdraw' });
    expect(h.rateLimit).not.toHaveBeenCalled();
    expect(h.decide).toHaveBeenCalledWith({ id: 'u1' }, 'p1', { action: 'withdraw' }, expect.anything());
  });

  it('rejects an unknown action', async () => {
    await expect(call('POST', 'p1', { action: 'delete' })).rejects.toThrow();
  });

  it('lets a refusal from the shared logic propagate', async () => {
    h.decide.mockRejectedValue(Object.assign(new Error('stale'), { statusCode: 409, code: 'stale_base' }));
    await expect(call('POST', 'p1', { action: 'accept', contentHash: 'h1' })).rejects.toMatchObject({
      statusCode: 409,
    });
  });
});
