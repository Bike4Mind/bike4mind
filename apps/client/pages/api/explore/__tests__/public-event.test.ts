import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import nc from 'next-connect';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({
  baseApiOptions: undefined as unknown,
  increment: vi.fn(async (..._args: unknown[]) => undefined),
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
vi.mock('@bike4mind/database/models/analytics/ExploreDailyTotalModel', () => ({
  exploreDailyTotalRepository: { increment: h.increment },
}));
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

import handler from '../public-event';

const BROWSER =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

type Call = { body?: Record<string, unknown>; ip?: string; userAgent?: string };
const call = async ({ body = { metric: 'visit' }, ip = '8.8.8.8', userAgent = BROWSER }: Call = {}) => {
  // next-connect waits for the response's "finish", which the mock emits only with a real emitter.
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: '/api/explore/public-event',
      body,
      headers: { 'x-forwarded-for': ip, 'user-agent': userAgent },
    },
    { eventEmitter: EventEmitter }
  );
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeEach(() => {
  h.increment.mockClear();
  h.counters.clear();
  h.settings = new Set(['EnableExplore', 'EnableExplorePublic']);
});

describe('POST /api/explore/public-event', () => {
  it('needs no session', () => {
    expect(h.baseApiOptions).toEqual({ auth: false, allowedMethods: ['POST'] });
  });

  it.each(['visit', 'page_open', 'signup_click'])('counts a %s and passes on nothing but the metric', async metric => {
    const res = await call({ body: { metric } });
    expect(res._getStatusCode()).toBe(204);
    expect(h.increment.mock.calls).toEqual([[metric]]);
  });

  it.each([
    {},
    { metric: 'search' },
    { metric: 'page_open', publicId: 'p1' },
    { metric: 'visit', q: 'secret plans' },
    { metric: 'visit', count: 50 },
  ])('answers 400 for %j and counts nothing', async body => {
    expect((await call({ body }))._getStatusCode()).toBe(400);
    expect(h.increment).not.toHaveBeenCalled();
  });

  it('does not count a crawler', async () => {
    const res = await call({ userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' });
    expect(res._getStatusCode()).toBe(204);
    expect(h.increment).not.toHaveBeenCalled();
  });

  it.each([[[]], [['EnableExplore']], [['EnableExplorePublic']]])('answers 403 with only %j on', async on => {
    h.settings = new Set(on);
    const res = await call();
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(h.increment).not.toHaveBeenCalled();
  });

  it('allows 60 events a minute from one address', async () => {
    for (let i = 0; i < 60; i += 1) expect((await call())._getStatusCode()).toBe(204);
    expect((await call())._getStatusCode()).toBe(429);
    expect(h.increment).toHaveBeenCalledTimes(60);
    expect((await call({ ip: '1.1.1.1' }))._getStatusCode()).toBe(204);
  });
});
