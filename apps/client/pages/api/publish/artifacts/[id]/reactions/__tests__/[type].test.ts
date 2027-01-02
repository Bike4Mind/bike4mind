import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { addExploreReaction, removeExploreReaction, baseApiOptions, rateLimitOptions, middlewares } = vi.hoisted(() => ({
  addExploreReaction: vi.fn(),
  removeExploreReaction: vi.fn(),
  baseApiOptions: [] as unknown[],
  rateLimitOptions: [] as unknown[],
  middlewares: [] as unknown[],
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    baseApiOptions.push(options);
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const verb =
      (name: string) =>
      (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h[name] = fns[fns.length - 1]), chain);
    const chain: Record<string, unknown> & ((req: { method?: string }, res: unknown) => unknown) = Object.assign(
      (req: { method?: string }, res: unknown) => h[req.method ?? 'GET']?.(req, res),
      { use: (fn: unknown) => (middlewares.push(fn), chain), put: verb('PUT'), delete: verb('DELETE') }
    );
    return chain;
  },
}));
vi.mock('@server/services/publish/exploreAccess', () => ({
  requireExploreAccess: () => ({ requiresFeature: 'EnableExplore' }),
}));
vi.mock('@server/middlewares/csrfProtection', () => ({ csrfProtection: () => () => undefined }));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => (rateLimitOptions.push(options), () => undefined),
}));
vi.mock('@server/services/publish/viewerTeam', () => ({ viewerTeamIds: async () => ['team-1'] }));
vi.mock('@server/services/publish/exploreReactions', () => ({ addExploreReaction, removeExploreReaction }));

import handler from '../[type]';

const call = async (
  method: 'PUT' | 'DELETE',
  query: Record<string, string>,
  user: { id: string } | null = { id: 'u1' }
) => {
  const { req, res } = createMocks({ method, query });
  Object.assign(req, { user: user ?? undefined });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

const OK = { status: 'ok', reactionCounts: { hot: 1, useful: 0, beautiful: 0, mindblown: 0 }, myReactions: ['hot'] };

describe('/api/publish/artifacts/[id]/reactions/[type]', () => {
  beforeEach(() => {
    addExploreReaction.mockReset().mockResolvedValue(OK);
    removeExploreReaction.mockReset().mockResolvedValue(OK);
  });

  it('is for signed-in app sessions, limited to 60 a minute per route', () => {
    expect(baseApiOptions[0]).toMatchObject({ auth: 'jwtOnly', allowedMethods: ['PUT', 'DELETE'] });
    expect(rateLimitOptions[0]).toEqual({ limit: 60, windowMs: 60_000, bucket: 'explore-reaction' });
  });

  it('answers only while Explore is open to the caller (EnableExplore, or an admin)', () => {
    expect(middlewares).toContainEqual({ requiresFeature: 'EnableExplore' });
  });

  it('PUT adds the reaction and answers the totals without the status', async () => {
    const res = await call('PUT', { id: 'pub1', type: 'hot' });

    expect(addExploreReaction).toHaveBeenCalledWith({
      publicId: 'pub1',
      type: 'hot',
      userId: 'u1',
      teamIds: ['team-1'],
    });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ reactionCounts: OK.reactionCounts, myReactions: ['hot'] });
  });

  it('DELETE takes it back', async () => {
    const res = await call('DELETE', { id: 'pub1', type: 'mindblown' });

    expect(removeExploreReaction).toHaveBeenCalledWith({ publicId: 'pub1', type: 'mindblown', userId: 'u1' });
    expect(res._getStatusCode()).toBe(200);
  });

  it.each([
    ['not_found', 404],
    ['own_page', 403],
  ])('maps %s to %i', async (status, code) => {
    addExploreReaction.mockResolvedValue({ status });
    expect((await call('PUT', { id: 'pub1', type: 'hot' }))._getStatusCode()).toBe(code);
  });

  it.each([
    ['an unknown type', { id: 'pub1', type: 'like' }],
    ['an over-long id', { id: 'x'.repeat(65), type: 'hot' }],
  ])('answers 400 for %s', async (_label, query) => {
    expect((await call('PUT', query))._getStatusCode()).toBe(400);
    expect(addExploreReaction).not.toHaveBeenCalled();
  });

  it('answers 401 without a user', async () => {
    expect((await call('PUT', { id: 'pub1', type: 'hot' }, null))._getStatusCode()).toBe(401);
  });
});
