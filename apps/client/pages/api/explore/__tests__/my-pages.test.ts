import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({
  baseApiOptions: undefined as unknown,
  middlewares: [] as unknown[],
  list: vi.fn(async () => ({ pages: [], audience: 'members' })),
  add: vi.fn(async () => 2),
}));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.baseApiOptions = options;
    const handlers: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method: string }, res: unknown) => handlers[req.method](req, res), {
      use: (fn: unknown) => (h.middlewares.push(fn), chain),
      get: (fn: (typeof handlers)[string]) => ((handlers.GET = fn), chain),
      post: (fn: (typeof handlers)[string]) => ((handlers.POST = fn), chain),
    }) as unknown as Record<string, unknown>;
    return chain;
  },
}));
vi.mock('@server/services/publish/exploreAccess', () => ({ requireExploreAccess: () => 'explore access' }));
vi.mock('@server/services/publish/exploreMyPages', () => ({ listAddablePages: h.list, addPagesToExplore: h.add }));

import handler from '../my-pages';

const call = async (method: 'GET' | 'POST', body?: Record<string, unknown>, user: unknown = { id: 'owner-1' }) => {
  const { req, res } = createMocks({ method, body });
  Object.assign(req, { user });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return { req, res };
};

describe('/api/explore/my-pages', () => {
  beforeEach(() => {
    h.list.mockClear();
    h.add.mockClear();
  });

  it('is for signed-in app sessions with Explore', () => {
    expect(h.baseApiOptions).toEqual({ auth: 'jwtOnly', allowedMethods: ['GET', 'POST'] });
    expect(h.middlewares).toEqual(['explore access']);
  });

  it("lists the caller's own pages, uncached", async () => {
    const { res } = await call('GET');
    expect(res._getJSONData()).toEqual({ pages: [], audience: 'members' });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(h.list).toHaveBeenCalledWith('owner-1');
  });

  it('adds the picked pages and answers with the count', async () => {
    const body = { publicIds: ['a', 'b'], audience: 'everyone' };
    const { req, res } = await call('POST', body);
    expect(res._getJSONData()).toEqual({ count: 2 });
    expect(h.add).toHaveBeenCalledWith({ id: 'owner-1' }, body, req);
  });

  it.each([
    ['no pages', { publicIds: [], audience: 'members' }],
    ['no audience', { publicIds: ['a'] }],
    ['an unknown field', { publicIds: ['a'], audience: 'members', all: true }],
  ])('answers 400 for %s', async (_name, body) => {
    expect((await call('POST', body)).res._getStatusCode()).toBe(400);
    expect(h.add).not.toHaveBeenCalled();
  });

  it('answers 401 without a user', async () => {
    expect((await call('GET', undefined, null)).res._getStatusCode()).toBe(401);
    expect((await call('POST', { publicIds: ['a'], audience: 'members' }, null)).res._getStatusCode()).toBe(401);
    expect(h.list).not.toHaveBeenCalled();
    expect(h.add).not.toHaveBeenCalled();
  });
});
