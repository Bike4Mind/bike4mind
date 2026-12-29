import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({
  options: [] as unknown[],
  middlewares: [] as unknown[],
  list: vi.fn(async () => []),
  read: vi.fn(async () => ({ artifactId: 'a' })),
  answer: vi.fn(async () => undefined),
}));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.options.push(options);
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
vi.mock('@server/services/publish/exploreSuggestions', () => ({
  listExploreSuggestions: h.list,
  readExploreSuggestion: h.read,
  answerExploreSuggestion: h.answer,
}));

import listHandler from '../index';
import oneHandler from '../[artifactId]';

const call = async (
  handler: unknown,
  { user = { id: 'owner-1' } as unknown, ...request }: Parameters<typeof createMocks>[0] & { user?: unknown }
) => {
  const { req, res } = createMocks(request);
  Object.assign(req, { user });
  await (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

describe('/api/explore/suggestions', () => {
  beforeEach(() => [h.list, h.read, h.answer].forEach(mock => mock.mockClear()));

  it('is for signed-in app sessions with Explore', () => {
    expect(h.options).toEqual([
      { auth: 'jwtOnly', allowedMethods: ['GET'] },
      { auth: 'jwtOnly', allowedMethods: ['GET', 'POST'] },
    ]);
    expect(h.middlewares).toEqual(['explore access', 'explore access']);
  });

  it("lists the caller's own suggestions, uncached", async () => {
    const res = await call(listHandler, { method: 'GET' });
    expect(res._getJSONData()).toEqual({ suggestions: [] });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(h.list).toHaveBeenCalledWith('owner-1', undefined);
    await call(listHandler, { method: 'GET', query: { artifactId: 'a' } });
    expect(h.list).toHaveBeenLastCalledWith('owner-1', 'a');
  });

  it('answers with one to look over, uncached', async () => {
    const res = await call(oneHandler, { method: 'GET', query: { artifactId: 'a' } });
    expect(res._getJSONData()).toEqual({ artifactId: 'a' });
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(h.read).toHaveBeenCalledWith('owner-1', 'a');
  });

  it('stores an answer', async () => {
    const res = await call(oneHandler, { method: 'POST', query: { artifactId: 'a' }, body: { action: 'dismiss' } });
    expect(res.statusCode).toBe(204);
    expect(h.answer).toHaveBeenCalledWith('owner-1', 'a', 'dismiss');
  });

  it.each([
    ['an unknown action', { artifactId: 'a' }, { action: 'publish' }],
    ['extra fields', { artifactId: 'a' }, { action: 'dismiss', userId: 'owner-2' }],
    ['a very long id', { artifactId: 'a'.repeat(101) }, { action: 'dismiss' }],
  ])('refuses %s', async (_name, query, body) => {
    const res = await call(oneHandler, { method: 'POST', query, body });
    expect(res.statusCode).toBe(400);
    expect(h.answer).not.toHaveBeenCalled();
  });

  it('refuses a request without a user', async () => {
    const query = { artifactId: 'a' };
    const responses = await Promise.all([
      call(listHandler, { method: 'GET', user: null }),
      call(oneHandler, { method: 'GET', query, user: null }),
      call(oneHandler, { method: 'POST', query, body: { action: 'dismiss' }, user: null }),
    ]);
    expect(responses.map(res => res.statusCode)).toEqual([401, 401, 401]);
  });
});
