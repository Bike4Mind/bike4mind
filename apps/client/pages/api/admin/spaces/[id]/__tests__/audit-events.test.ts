// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { createMocks } from 'node-mocks-http';

type Handler = (req: Request, res: Response) => Promise<unknown>;

const mocks = vi.hoisted(() => ({
  handler: null as Handler | null,
  options: null as Record<string, unknown> | null,
  findLiveById: vi.fn(),
  listBySpace: vi.fn(),
  assertFullAdmin: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: Record<string, unknown>) => {
    mocks.options = options;
    const chain = {
      get: (fn: Handler) => {
        mocks.handler = fn;
        return fn;
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  SPACE_AUDIT_LIST_MAX: 200,
  spaceRepository: { findLiveById: mocks.findLiveById },
  spaceAuditRepository: { listBySpace: mocks.listBySpace },
}));
vi.mock('@server/spaces/adminSpaces', () => ({ assertFullAdminForSpaces: mocks.assertFullAdmin }));

import '@pages/api/admin/spaces/[id]/audit-events';

const call = async (query: Record<string, string>) => {
  const { req, res } = createMocks({ method: 'GET', query });
  (req as unknown as { user: unknown }).user = { id: 'admin' };
  await mocks.handler!(req as unknown as Request, res as unknown as Response);
  return res;
};

describe('GET /api/admin/spaces/[id]/audit-events', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findLiveById.mockResolvedValue({ id: 'space-1' });
    mocks.listBySpace.mockResolvedValue([{ id: 'e1', action: 'member.joined' }]);
  });

  it('is behind adminApi with the read permission the other Space admin reads use', () => {
    expect(mocks.options?.adminPermissions).toEqual({ GET: 'users:moderate' });
  });

  it('refuses a caller who is not a full admin before reading anything', async () => {
    mocks.assertFullAdmin.mockImplementationOnce(() => {
      throw new Error('forbidden');
    });
    await expect(call({ id: 'space-1' })).rejects.toThrow('forbidden');
    expect(mocks.listBySpace).not.toHaveBeenCalled();
  });

  it('returns the page with the default limit', async () => {
    const res = await call({ id: 'space-1' });
    expect(res._getJSONData()).toEqual({ events: [{ id: 'e1', action: 'member.joined' }] });
    expect(mocks.listBySpace).toHaveBeenCalledWith('space-1', { limit: 50, before: undefined });
  });

  it('returns a nextCursor on a full page that round-trips back into the query', async () => {
    const createdAt = new Date('2026-01-02T03:04:05.678Z');
    const id = '65a1b2c3d4e5f60718293a4b';
    mocks.listBySpace.mockResolvedValueOnce([{ id, createdAt, action: 'member.joined' }]);
    const first = (await call({ id: 'space-1', limit: '1' }))._getJSONData();
    expect(first.nextCursor).toEqual(expect.any(String));

    mocks.listBySpace.mockResolvedValueOnce([]);
    await call({ id: 'space-1', limit: '1', cursor: first.nextCursor });
    expect(mocks.listBySpace).toHaveBeenLastCalledWith('space-1', { limit: 1, before: { createdAt, id } });
  });

  it('omits nextCursor on a short page', async () => {
    const res = await call({ id: 'space-1', limit: '10' });
    expect(res._getJSONData().nextCursor).toBeUndefined();
  });

  it('rejects an over-cap limit and a malformed cursor with 400', async () => {
    const bad = (t: unknown, i: unknown) => Buffer.from(JSON.stringify({ t, i })).toString('base64url');
    await expect(call({ id: 'space-1', limit: '201' })).rejects.toThrow();
    for (const cursor of ['nope', bad('x', 'abc'), bad(1, 'not-an-object-id'), bad(null, null)]) {
      await expect(call({ id: 'space-1', cursor })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(mocks.listBySpace).not.toHaveBeenCalled();
  });

  it('404s an unknown Space', async () => {
    mocks.findLiveById.mockResolvedValueOnce(null);
    await expect(call({ id: 'gone' })).rejects.toThrow('Space not found');
  });
});
