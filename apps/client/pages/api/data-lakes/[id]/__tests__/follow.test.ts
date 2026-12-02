// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  post: null as null | ((req: unknown, res: unknown) => Promise<unknown>),
  del: null as null | ((req: unknown, res: unknown) => Promise<unknown>),
  assertLakeAccessById: vi.fn(),
  follow: vi.fn(),
  unfollow: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.post = (fn: typeof h.post) => ((h.post = fn), chain);
    chain.delete = (fn: typeof h.del) => ((h.del = fn), chain);
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: () => (_r: unknown, _s: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toAccessContext: vi.fn(async () => ({ userId: 'user-a' })),
}));
vi.mock('@bike4mind/services', () => ({ dataLakeService: { assertLakeAccessById: h.assertLakeAccessById } }));
vi.mock('@bike4mind/database', () => ({
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  lakeFollowRepository: { follow: h.follow, unfollow: h.unfollow },
}));

import '../follow';

const LAKE_ID = 'a'.repeat(24);
const makeRes = () => ({ json: vi.fn() });
const makeReq = (id: string) => ({ query: { id }, user: { id: 'user-a' } });

beforeEach(() => {
  h.assertLakeAccessById.mockReset();
  h.follow.mockReset();
  h.unfollow.mockReset();
});

describe('POST /api/data-lakes/[id]/follow', () => {
  it('follows an active public lake', async () => {
    h.assertLakeAccessById.mockResolvedValue({ id: LAKE_ID, isPublic: true, status: 'active' });
    const res = makeRes();
    await h.post!(makeReq(LAKE_ID), res);
    expect(h.follow).toHaveBeenCalledWith('user-a', LAKE_ID, 'user');
    expect(res.json).toHaveBeenCalledWith({ data: { followed: true } });
  });

  it('answers a private lake, an unreadable lake, an unknown id and a draft lake with the same 404', async () => {
    const outcomes: unknown[] = [];
    const attempt = async (setup: () => void, id = LAKE_ID) => {
      setup();
      outcomes.push(await h.post!(makeReq(id), makeRes()).catch((e: unknown) => e));
    };
    await attempt(() => h.assertLakeAccessById.mockResolvedValue({ id: LAKE_ID, isPublic: false, status: 'active' }));
    await attempt(() => h.assertLakeAccessById.mockResolvedValue({ id: LAKE_ID, isPublic: true, status: 'draft' }));
    await attempt(() =>
      h.assertLakeAccessById.mockRejectedValue(Object.assign(new Error('Data lake not found'), { statusCode: 404 }))
    );
    await attempt(() => undefined, 'not-an-object-id');
    expect(outcomes.map(e => (e as { statusCode: number }).statusCode)).toEqual([404, 404, 404, 404]);
    expect(new Set(outcomes.map(e => (e as Error).message)).size).toBe(1);
    expect(h.follow).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/data-lakes/[id]/follow', () => {
  it('unfollows without any lake access check, and is repeatable', async () => {
    const res = makeRes();
    await h.del!(makeReq(LAKE_ID), res);
    await h.del!(makeReq(LAKE_ID), makeRes());
    expect(h.assertLakeAccessById).not.toHaveBeenCalled();
    expect(h.unfollow).toHaveBeenCalledWith('user-a', LAKE_ID);
    expect(res.json).toHaveBeenCalledWith({ data: { followed: false } });
  });

  it('answers a malformed id with the same 404 as follow and skips the repository', async () => {
    const err = await h.del!(makeReq('not-an-object-id'), makeRes()).catch((e: unknown) => e);
    expect((err as { statusCode: number }).statusCode).toBe(404);
    expect((err as Error).message).toBe('Data lake not found');
    expect(h.unfollow).not.toHaveBeenCalled();
  });
});
