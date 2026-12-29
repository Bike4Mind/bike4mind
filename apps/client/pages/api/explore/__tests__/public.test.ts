import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import nc from 'next-connect';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({
  baseApiOptions: undefined as unknown,
  list: vi.fn(async (_input: unknown): Promise<unknown> => ({ items: [], nextSkip: null })),
  settings: new Set<string>(),
  counters: new Map<string, number>(),
}));

// The route's real middleware chain, without the database and session plumbing.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.baseApiOptions = options;
    return nc({
      onError: (error: { statusCode?: number; message: string }, _req: unknown, res: never) =>
        (res as { status: (code: number) => { json: (body: unknown) => void } })
          .status(error.statusCode ?? 500)
          .json({ error: error.message }),
    });
  },
}));
vi.mock('@server/services/publish/listExplorePages', () => ({ listPublicExplorePages: h.list }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/middlewares/featureFlag')>()),
  isFeatureEnabled: async (key: string) => h.settings.has(key),
}));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({
  cacheRepository: {
    tryIncrementWithinLimitFixedWindow: async (key: string, limit: number, windowMs: number) => {
      const count = (h.counters.get(key) ?? 0) + 1;
      h.counters.set(key, count);
      return { success: count <= limit, expiresAt: new Date(Date.now() + windowMs) };
    },
  },
}));

import handler from '../public';

type Call = { query?: Record<string, string | string[]>; ip?: string; user?: { id: string; isAdmin?: boolean } };
const call = async ({ query = {}, ip = '8.8.8.8', user }: Call = {}) => {
  // next-connect waits for the response's "finish", which the mock emits only with a real emitter.
  const { req, res } = createMocks(
    { method: 'GET', url: '/api/explore/public', query, headers: { 'x-forwarded-for': ip } },
    { eventEmitter: EventEmitter }
  );
  Object.assign(req, { user });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};
const times = async (count: number, input: Call) => {
  const statuses: number[] = [];
  for (let i = 0; i < count; i += 1) statuses.push((await call(input))._getStatusCode());
  return statuses;
};

beforeEach(() => {
  h.list.mockClear();
  h.counters.clear();
  h.settings = new Set(['EnableExplore', 'EnableExplorePublic']);
});

describe('GET /api/explore/public', () => {
  it('needs no session', () => {
    expect(h.baseApiOptions).toEqual({ auth: false, allowedMethods: ['GET'] });
  });

  it('gives a signed-in caller the same answer as anyone else', async () => {
    const visitor = await call({ query: { tab: 'new' } });
    const member = await call({ query: { tab: 'new' }, user: { id: 'u1', isAdmin: true } });

    expect(member._getJSONData()).toEqual(visitor._getJSONData());
    expect(h.list.mock.calls[1]).toEqual(h.list.mock.calls[0]);
    expect(h.list).toHaveBeenLastCalledWith({ query: { tab: 'new', period: 'day', limit: 24, skip: 0 } });
  });

  it('has no team list, not even for a signed-in caller', async () => {
    const res = await call({ query: { tab: 'team' }, user: { id: 'u1', isAdmin: true } });

    expect(res._getStatusCode()).toBe(400);
    expect(h.list).not.toHaveBeenCalled();
  });

  it('may be cached for a minute, except a search', async () => {
    expect((await call()).getHeader('Cache-Control')).toBe('public, max-age=60');
    expect((await call({ query: { q: ' ' } })).getHeader('Cache-Control')).toBe('public, max-age=60');
    expect((await call({ query: { q: 'maps' } })).getHeader('Cache-Control')).toBe('no-store');
  });

  it.each([[[]], [['EnableExplore']], [['EnableExplorePublic']]])(
    'answers 403 with only %j on, even to an admin',
    async on => {
      h.settings = new Set(on);
      const res = await call({ user: { id: 'u1', isAdmin: true } });
      expect(res._getStatusCode()).toBe(403);
      expect(res._getJSONData()).toMatchObject({ code: 'FEATURE_DISABLED' });
      expect(res.getHeader('Cache-Control')).toBe('no-store');
      expect(h.list).not.toHaveBeenCalled();
    }
  );

  it.each([{ skip: '961' }, { limit: '500' }, { tab: 'nope' }, { q: ['a', 'b'] }])(
    'answers 400 for %j without listing',
    async query => {
      const res = await call({ query });
      expect(res._getStatusCode()).toBe(400);
      expect(res.getHeader('Cache-Control')).toBe('no-store');
      expect(h.list).not.toHaveBeenCalled();
    }
  );

  it('allows 60 requests a minute from one address, signed in or not', async () => {
    const statuses = await times(60, { user: { id: 'u1' } });
    expect(new Set(statuses)).toEqual(new Set([200]));

    const limited = await call();
    expect(limited._getStatusCode()).toBe(429);
    expect(limited.getHeader('Cache-Control')).toBe('no-store');
    expect(limited.getHeader('Retry-After')).toBeDefined();
    expect((await call({ ip: '1.1.1.1' }))._getStatusCode()).toBe(200);
  });

  it('allows 20 of them to be searches', async () => {
    const search = { query: { q: 'maps' } };
    expect(new Set(await times(20, search))).toEqual(new Set([200]));
    expect((await call(search))._getStatusCode()).toBe(429);
    expect((await call())._getStatusCode()).toBe(200);
  });
});
