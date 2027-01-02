import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { listExplorePages, viewerTeamIds, countMembersOnlyPages, countAddablePages, baseApiOptions, middlewares } =
  vi.hoisted(() => ({
    listExplorePages: vi.fn(async () => ({ items: [], nextSkip: null })),
    viewerTeamIds: vi.fn(async (): Promise<string[]> => ['team-1']),
    countMembersOnlyPages: vi.fn(async () => 2),
    countAddablePages: vi.fn(async () => 6),
    baseApiOptions: [] as unknown[],
    middlewares: [] as unknown[],
  }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    baseApiOptions.push(options);
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain: Record<string, unknown> & ((req: { method?: string }, res: unknown) => unknown) = Object.assign(
      (req: { method?: string }, res: unknown) => h[req.method ?? 'GET']?.(req, res),
      {
        use: (fn: unknown) => (middlewares.push(fn), chain),
        get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.GET = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@server/services/publish/listExplorePages', () => ({ listExplorePages }));
vi.mock('@server/services/publish/viewerTeam', () => ({ viewerTeamIds }));
vi.mock('@server/services/publish/exploreAudience', () => ({ countMembersOnlyPages }));
vi.mock('@server/services/publish/exploreMyPages', () => ({ countAddablePages }));
vi.mock('@server/services/publish/exploreAccess', () => ({
  requireExploreAccess: () => ({ requiresFeature: 'EnableExplore' }),
}));

import handler from '../index';

const call = async (query: Record<string, string>, user: { id: string } | null = { id: 'viewer-1' }) => {
  const { req, res } = createMocks({ method: 'GET', query });
  Object.assign(req, { user: user ?? undefined });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

describe('GET /api/explore', () => {
  beforeEach(() => {
    listExplorePages.mockClear();
    countMembersOnlyPages.mockClear();
  });

  it('is for signed-in app sessions only', () => {
    expect(baseApiOptions[0]).toMatchObject({ auth: 'jwtOnly', allowedMethods: ['GET'] });
  });

  it('answers only while Explore is open to the caller (EnableExplore, or an admin)', () => {
    expect(middlewares).toContainEqual({ requiresFeature: 'EnableExplore' });
  });

  it('passes the parsed query and the viewer to the listing', async () => {
    const res = await call({ tab: 'new', limit: '12', q: ' maps ' });

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(listExplorePages).toHaveBeenCalledWith({
      viewerId: 'viewer-1',
      teamIds: [],
      query: { tab: 'new', period: 'day', limit: 12, skip: 0, q: 'maps' },
    });
  });

  it("lists the team on the caller's own account, whatever team the request names", async () => {
    const user = { id: 'viewer-1', organizationId: 'team-1' };
    await call({ tab: 'team', teamId: 'team-2', organizationId: 'team-2' }, user);

    expect(viewerTeamIds).toHaveBeenCalledWith(user);
    expect(listExplorePages).toHaveBeenCalledWith({
      viewerId: 'viewer-1',
      teamIds: ['team-1'],
      query: { tab: 'team', period: 'day', limit: 24, skip: 0 },
    });
  });

  it("adds the caller's own page counts to the first page only", async () => {
    expect((await call({}))._getJSONData()).toEqual({
      items: [],
      nextSkip: null,
      membersOnlyCount: 2,
      addableCount: 6,
    });
    expect(countMembersOnlyPages).toHaveBeenCalledWith('viewer-1');
    expect(countAddablePages).toHaveBeenCalledWith('viewer-1');
    expect((await call({ skip: '24' }))._getJSONData()).toEqual({ items: [], nextSkip: null });
  });

  it('still answers with the gallery when the count fails', async () => {
    countAddablePages.mockRejectedValueOnce(new Error('down'));
    const res = await call({});
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ items: [], nextSkip: null, membersOnlyCount: 2 });
  });

  it('leaves the members-only count off the team list, which has no use for it', async () => {
    const res = await call({ tab: 'team' }, { id: 'viewer-1', organizationId: 'team-1' });
    expect(res._getJSONData()).toEqual({ items: [], nextSkip: null, addableCount: 6 });
    expect(countMembersOnlyPages).not.toHaveBeenCalled();
  });

  it('answers 400 for a bad query without listing', async () => {
    const res = await call({ limit: '500' });

    expect(res._getStatusCode()).toBe(400);
    expect(listExplorePages).not.toHaveBeenCalled();
  });

  it('answers 401 without a user', async () => {
    const res = await call({}, null);

    expect(res._getStatusCode()).toBe(401);
    expect(listExplorePages).not.toHaveBeenCalled();
  });
});
