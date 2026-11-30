import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * GET /api/users/:id/userInvites is the invitee inbox. Each invite's recipient
 * arrays must be filtered to the caller's own email (the inbox checks
 * recipients.pending for the caller) so co-invitees' emails are not leaked.
 */

// `any` below is deliberate test-mock plumbing: typing the full next-connect /
// node-mocks-http chain adds no coverage value (matches the repo's handler-test convention).
const mockRefs = vi.hoisted(() => ({
  cacheKeyArgs: undefined as unknown[] | undefined,
  cacheOptions: undefined as { recache?: boolean } | undefined,
  getHandler: null as null | ((req: any, res: any) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const listOwnPendingInvites = vi.hoisted(() => vi.fn());
const flags = vi.hoisted(() => ({ spaces: true }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  isFeatureEnabled: vi.fn(async (name: string) => (name === 'EnableSpaces' ? flags.spaces : false)),
}));
vi.mock('@bike4mind/services', () => ({
  sharingService: { listOwnPendingInvites },
  // Cache is a pass-through in tests: run the factory directly.
  cacheService: {
    getCachedData: (_key: string, factory: () => unknown, options: { recache?: boolean }) => {
      mockRefs.cacheOptions = options;
      return factory();
    },
  },
}));
// inviteRepository/cacheRepository for the handler + FabFile.. for inviteManager's load.
vi.mock('@bike4mind/database', () => ({
  inviteRepository: {},
  cacheRepository: {},
  FabFile: {},
  Group: {},
  Organization: {},
  Session: {},
  User: {},
}));
vi.mock('@server/utils/cacheKeys', () => ({
  CacheKeys: {
    userInvites: (...args: unknown[]) => {
      mockRefs.cacheKeyArgs = args;
      return `userInvites:${args.join(':')}`;
    },
  },
}));

import '@pages/api/users/[id]/userInvites';

describe('GET /api/users/[id]/userInvites - inbox recipient filtering', () => {
  beforeEach(() => listOwnPendingInvites.mockClear());

  it('filters each invite to the caller, keeping the pending self-check working', async () => {
    listOwnPendingInvites.mockResolvedValue({
      data: [{ id: 'i1', recipients: { pending: ['me@x.com', 'other@x.com'], accepted: [], refused: [] } }],
      total: 1,
    });
    const { req, res } = createMocks({ method: 'GET', query: { id: 'me' } });
    (req as any).user = { id: 'me', email: 'me@x.com', isAdmin: false };
    await mockRefs.getHandler!(req, res);

    const body = res._getJSONData();
    expect(body.data[0].recipients.pending).toEqual(['me@x.com']);
    expect(body.pagination.total).toBe(1);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(JSON.stringify(body)).not.toContain('other@x.com');
  });
});

describe('GET /api/users/[id]/userInvites - Space invites behind EnableSpaces', () => {
  beforeEach(() => listOwnPendingInvites.mockClear());

  it('hides Space invites with EnableSpaces off and keeps the others', async () => {
    flags.spaces = false;
    listOwnPendingInvites.mockResolvedValue({
      data: [
        { id: 's1', type: 'Space', recipients: { pending: ['me@x.com'], accepted: [], refused: [] } },
        { id: 'p1', type: 'Project', recipients: { pending: ['me@x.com'], accepted: [], refused: [] } },
      ],
      total: 2,
    });
    const { req, res } = createMocks({ method: 'GET', query: { id: 'me' } });
    Object.assign(req, { user: { id: 'me', email: 'me@x.com', isAdmin: false } });
    await mockRefs.getHandler!(req, res);

    const body = res._getJSONData();
    const rows = Array.isArray(body) ? body : body.data;
    expect(rows.map((row: { id: string }) => row.id)).toEqual(['p1']);
  });

  it('returns Space invites unchanged with EnableSpaces on', async () => {
    flags.spaces = true;
    listOwnPendingInvites.mockResolvedValue({
      data: [{ id: 's1', type: 'Space', recipients: { pending: ['me@x.com'], accepted: [], refused: [] } }],
      total: 1,
    });
    const { req, res } = createMocks({ method: 'GET', query: { id: 'me' } });
    Object.assign(req, { user: { id: 'me', email: 'me@x.com', isAdmin: false } });
    await mockRefs.getHandler!(req, res);

    const body = res._getJSONData();
    const rows = Array.isArray(body) ? body : body.data;
    expect(rows.map((row: { id: string }) => row.id)).toEqual(['s1']);
  });
});

describe('GET /api/users/[id]/userInvites - cache key identity', () => {
  beforeEach(() => {
    listOwnPendingInvites.mockClear();
    mockRefs.cacheKeyArgs = undefined;
    listOwnPendingInvites.mockResolvedValue({ data: [], total: 0 });
  });

  it('keys the cache on the caller, not the route target', async () => {
    // listOwnPendingInvites always reads `currentUser`. Keying on the route param meant an
    // admin's request for another user's invites cached the ADMIN's invites under the
    // TARGET's key, and the target read them back for the next 60s.
    const { req, res } = createMocks({ method: 'GET', query: { id: 'target-user' } });
    (req as any).user = { id: 'admin-user', email: 'admin@x.com', isAdmin: true };
    await mockRefs.getHandler!(req, res);

    expect(mockRefs.cacheKeyArgs?.[0]).toBe('admin-user');
    expect(mockRefs.cacheKeyArgs?.[0]).not.toBe('target-user');
  });

  it('keys a self request on that same self id', async () => {
    const { req, res } = createMocks({ method: 'GET', query: { id: 'me' } });
    (req as any).user = { id: 'me', email: 'me@x.com', isAdmin: false };
    await mockRefs.getHandler!(req, res);

    expect(mockRefs.cacheKeyArgs?.[0]).toBe('me');
  });
});

describe('GET /api/users/[id]/userInvites - a re-read after a change', () => {
  const read = async (query: Record<string, string>) => {
    const { req, res } = createMocks({ method: 'GET', query: { id: 'me', ...query } });
    Object.assign(req, { user: { id: 'me', email: 'me@x.com', isAdmin: false } });
    await mockRefs.getHandler!(req, res);
  };

  beforeEach(() => {
    mockRefs.cacheOptions = undefined;
    listOwnPendingInvites.mockResolvedValue({ data: [], total: 0 });
  });

  it('serves a first read from the cache', async () => {
    await read({});
    expect(mockRefs.cacheOptions?.recache).toBe(false);
  });

  it('reads past the cache, and refreshes it, when asked for a fresh list', async () => {
    await read({ fresh: '1' });
    expect(mockRefs.cacheOptions?.recache).toBe(true);
  });
});

describe('GET /api/users/[id]/userInvites - cache headers', () => {
  it('marks a rejected request private, no-store too', async () => {
    const { req, res } = createMocks({ method: 'GET', query: { id: 'someone-else' } });
    (req as any).user = { id: 'me', email: 'me@x.com', isAdmin: false };
    await expect(mockRefs.getHandler!(req, res)).rejects.toThrow('Unauthorized');

    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });
});
