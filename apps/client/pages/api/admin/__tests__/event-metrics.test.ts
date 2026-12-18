import { describe, it, expect, vi } from 'vitest';
import { ApiKeyScope } from '@bike4mind/common';

// Captures the config so a test can assert requiredScopes: the scope gate lives in
// apiKeyAuth (real middleware, not exercised here), so asserting the handler is
// registered with it is the only guard available at this level.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (config?: unknown) => {
    const handlers: Record<string, (req: unknown, res: unknown) => Promise<unknown>> = {};
    const chain = async (req: { method: string }, res: unknown) => handlers[req.method](req, res);
    chain.use = () => chain;
    chain.get = (fn: (typeof handlers)[string]) => {
      handlers.GET = fn;
      return chain;
    };
    chain._config = config;
    return chain;
  },
}));

const h = vi.hoisted(() => ({ getCachedData: vi.fn(), find: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  CounterLog: { find: h.find },
  cacheRepository: {},
}));

vi.mock('@bike4mind/services', () => ({
  cacheService: { getCachedData: h.getCachedData },
}));

import handler from '../event-metrics';

describe('GET /api/admin/event-metrics', () => {
  it('requires the ADMIN scope so an under-scoped admin-owned key is 403d by apiKeyAuth', () => {
    const config = (handler as unknown as { _config?: { requiredScopes?: ApiKeyScope[] } })._config;
    expect(config?.requiredScopes).toEqual([ApiKeyScope.ADMIN]);
  });

  it('never returns prompt text an older event row or cached response still holds', async () => {
    h.getCachedData.mockResolvedValue([
      { id: '1', eventName: 'Prompt Heard', metadata: { sessionId: 's1', promptMessage: 'private prompt text' } },
    ]);
    const res = { json: vi.fn(), status: vi.fn() };

    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(
      { method: 'GET', query: {}, logger: { error: vi.fn() } },
      res
    );

    expect(res.json).toHaveBeenCalledWith([{ id: '1', eventName: 'Prompt Heard', metadata: { sessionId: 's1' } }]);
  });

  it('returns the same row shape for a fresh read and a cached read when metadata is absent', async () => {
    const lean = vi.fn().mockResolvedValue([
      {
        _id: 'a1',
        datetime: new Date('2026-01-01T00:00:00Z'),
        counterName: 'Some Event',
        userId: 'u1',
        userName: 'User',
        userLevel: 'free',
        counterValue: 1,
      },
    ]);
    h.find.mockReturnValue({ sort: () => ({ limit: () => ({ lean }) }) });
    const run = async () => {
      const res = { json: vi.fn(), status: vi.fn() };
      await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(
        { method: 'GET', query: {}, logger: { error: vi.fn() } },
        res
      );
      return res.json.mock.calls[0][0][0];
    };

    h.getCachedData.mockImplementationOnce(async (_key: string, fetcher: () => Promise<unknown>) => fetcher());
    const fresh = await run();

    // The cache round-trip turns an undefined metadata into null.
    h.getCachedData.mockResolvedValueOnce([{ ...fresh, metadata: null }]);
    const cached = await run();

    expect('metadata' in fresh).toBe(false);
    expect(cached).toEqual(fresh);
  });

  it('strips null metadata from cached rows and keeps real metadata untouched', async () => {
    h.getCachedData.mockResolvedValueOnce([
      { id: 'a', metadata: null },
      { id: 'b', metadata: { k: 1 } },
    ]);
    const res = { json: vi.fn(), status: vi.fn() };

    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(
      { method: 'GET', query: {}, logger: { error: vi.fn() } },
      res
    );

    expect(res.json).toHaveBeenCalledWith([{ id: 'a' }, { id: 'b', metadata: { k: 1 } }]);
  });
});
