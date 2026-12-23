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
vi.mock('@bike4mind/services/sharingService', () => ({ listOwnPendingInvites }));
// inviteRepository for the handler + FabFile.. for inviteManager's load.
vi.mock('@bike4mind/database/models/social/InviteModel', () => ({ inviteRepository: {} }));
// Working cache, so a route that caches this list again fails the freshness tests below.
const cacheStore = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({
  cacheRepository: {
    findByKey: async (key: string) => cacheStore.get(key) ?? null,
    createOrUpdate: async (entry: { key: string }) => cacheStore.set(entry.key, entry),
  },
}));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({ FabFile: {} }));
vi.mock('@bike4mind/database/models/social/GroupModel', () => ({ Group: {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ Organization: {} }));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({ Session: {} }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ User: {} }));

import '@pages/api/users/[id]/userInvites';

beforeEach(() => cacheStore.clear());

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

describe('GET /api/users/[id]/userInvites - freshness', () => {
  beforeEach(() => listOwnPendingInvites.mockReset());

  const invite = { id: 'i1', type: 'Project', recipients: { pending: ['me@x.com'], accepted: [], refused: [] } };
  const getInbox = async () => {
    const { req, res } = createMocks({ method: 'GET', query: { id: 'me' } });
    Object.assign(req, { user: { id: 'me', email: 'me@x.com', isAdmin: false } });
    await mockRefs.getHandler!(req, res);
    return res._getJSONData();
  };

  it('drops an invite answered since the previous request', async () => {
    listOwnPendingInvites
      .mockResolvedValueOnce({ data: [invite], total: 1 })
      .mockResolvedValueOnce({ data: [], total: 0 });

    expect((await getInbox()).data).toHaveLength(1);
    const second = await getInbox();
    expect(second.data).toEqual([]);
    expect(second.pagination.total).toBe(0);
  });

  it('shows an invite sent since the previous request', async () => {
    listOwnPendingInvites
      .mockResolvedValueOnce({ data: [], total: 0 })
      .mockResolvedValueOnce({ data: [invite], total: 1 });

    expect((await getInbox()).data).toEqual([]);
    const second = await getInbox();
    expect(second.data.map((row: { id: string }) => row.id)).toEqual(['i1']);
    expect(second.pagination.total).toBe(1);
  });
});

describe('GET /api/users/[id]/userInvites - admin request for another user', () => {
  it('lists the invites of the caller, not the route target', async () => {
    listOwnPendingInvites.mockReset().mockResolvedValue({ data: [], total: 0 });
    const user = { id: 'admin-user', email: 'admin@x.com', isAdmin: true };
    const { req, res } = createMocks({ method: 'GET', query: { id: 'target-user' } });
    Object.assign(req, { user });
    await mockRefs.getHandler!(req, res);

    expect(listOwnPendingInvites).toHaveBeenCalledWith(user, { limit: 20, page: 1 }, expect.anything());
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
