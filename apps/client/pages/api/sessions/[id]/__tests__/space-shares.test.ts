// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, RouteHandler>,
  baseApiOptions: undefined as unknown,
  middleware: [] as unknown[],
  findShareAccessById: vi.fn(),
  findLiveById: vi.fn(),
  loadSpaceForMember: vi.fn(),
  rescope: vi.fn(),
  updateOne: vi.fn(),
  exists: vi.fn(),
  storedSpaces: [] as { spaceId: string; permissions: string[] }[],
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    use: (m: unknown) => (h.middleware.push(m), chain),
    post: (fn: RouteHandler) => ((h.handlers.POST = fn), chain),
    delete: (fn: RouteHandler) => ((h.handlers.DELETE = fn), chain),
  };
  return { baseApi: (options: unknown) => ((h.baseApiOptions = options), chain) };
});
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: (flag: string) => `flag:${flag}`,
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { shareable: { findShareAccessById: h.findShareAccessById } },
  Session: {
    updateOne: h.updateOne,
    exists: h.exists,
    findById: () => ({ lean: () => Promise.resolve({ spaces: h.storedSpaces }) }),
  },
}));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({
  spaceRepository: { findLiveById: h.findLiveById },
}));
vi.mock('@server/websocket/rescopeUserSubscriptions', () => ({ rescopeUserSubscriptions: h.rescope }));
vi.mock('@server/spaces/spaceAccess', () => ({ loadSpaceForMember: h.loadSpaceForMember }));

await import('../space-shares');

const SESSION = 'session-1';
const call = async (method: 'POST' | 'DELETE', opts: { body?: unknown; query?: Record<string, string> } = {}) => {
  const { req, res } = createMocks({
    method,
    query: { id: SESSION, ...opts.query },
    body: opts.body as Record<string, unknown>,
  });
  Object.assign(req, { user: { id: 'sharer', groups: [] } });
  await h.handlers[method](req, res);
  return res;
};
const space = (fields: Record<string, unknown> = {}) => ({
  id: 'space-1',
  ownerUserId: 'space-owner',
  members: [{ userId: 'sharer', role: 'member' }],
  parentOrganizationId: null,
  ...fields,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.storedSpaces = [];
  h.updateOne.mockResolvedValue({ modifiedCount: 1 });
});

describe('/api/sessions/[id]/space-shares', () => {
  it('is web-only and behind EnableSpaces', () => {
    expect(h.baseApiOptions).toEqual({ auth: 'jwtOnly' });
    expect(h.middleware).toContain('flag:EnableSpaces');
  });

  describe('POST', () => {
    it('shares a personal notebook read-only under the canonical Space id', async () => {
      h.findShareAccessById.mockResolvedValue({ id: SESSION });
      h.loadSpaceForMember.mockResolvedValue(space());
      h.storedSpaces = [{ spaceId: 'space-1', permissions: ['read'] }];
      const res = await call('POST', { body: { spaceId: 'SPACE-1' } });
      expect(res._getStatusCode()).toBe(200);
      expect(h.loadSpaceForMember).toHaveBeenCalledWith(expect.objectContaining({ id: 'sharer' }), 'space-1');
      expect(h.updateOne).toHaveBeenCalledWith(
        { _id: SESSION, 'spaces.spaceId': { $ne: 'space-1' } },
        { $push: { spaces: { spaceId: 'space-1', permissions: ['read'] } } },
        { runValidators: true }
      );
      expect(res._getJSONData()).toEqual({ spaces: h.storedSpaces });
    });

    it('refuses a caller without share access with the same 404 as a missing notebook', async () => {
      h.findShareAccessById.mockResolvedValue(null);
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('Session not found');
      expect(h.loadSpaceForMember).not.toHaveBeenCalled();
      expect(h.updateOne).not.toHaveBeenCalled();
    });

    it('writes nothing when the Space lookup refuses (missing, deleted or not a member)', async () => {
      h.findShareAccessById.mockResolvedValue({ id: SESSION });
      h.loadSpaceForMember.mockRejectedValue(new Error('Space not found'));
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('Space not found');
      expect(h.updateOne).not.toHaveBeenCalled();
    });

    it('keeps an org notebook inside its org', async () => {
      h.findShareAccessById.mockResolvedValue({ id: SESSION, organizationId: 'org-1' });
      h.loadSpaceForMember.mockResolvedValue(space({ parentOrganizationId: 'org-2' }));
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('inside that organization');
      h.loadSpaceForMember.mockResolvedValue(space());
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('inside that organization');
      h.loadSpaceForMember.mockResolvedValue(space({ parentOrganizationId: 'org-1' }));
      expect((await call('POST', { body: { spaceId: 'space-1' } }))._getStatusCode()).toBe(200);
    });

    it('rejects a missing spaceId', async () => {
      await expect(call('POST', { body: {} })).rejects.toThrow();
      expect(h.findShareAccessById).not.toHaveBeenCalled();
    });
  });

  describe('DELETE', () => {
    it('removes the share for a caller with share access', async () => {
      h.findShareAccessById.mockResolvedValue({ id: SESSION });
      const res = await call('DELETE', { query: { spaceId: 'space-1' } });
      expect(res._getStatusCode()).toBe(200);
      expect(h.updateOne).toHaveBeenCalledWith(
        { _id: SESSION, 'spaces.spaceId': 'space-1' },
        { $pull: { spaces: { spaceId: 'space-1' } } },
        { runValidators: true }
      );
    });

    it('rescopes the owner and every member of the Space once the share is removed', async () => {
      h.findShareAccessById.mockResolvedValue({ id: SESSION });
      h.findLiveById.mockResolvedValue(space({ members: [{ userId: 'm1' }, { userId: 'm2' }] }));
      await call('DELETE', { query: { spaceId: 'space-1' } });
      expect(h.rescope).toHaveBeenCalledExactlyOnceWith(['space-owner', 'm1', 'm2'], undefined);
      expect(h.updateOne.mock.invocationCallOrder[0]).toBeLessThan(h.rescope.mock.invocationCallOrder[0]);
    });

    it('does not rescope when the share was already absent', async () => {
      h.findShareAccessById.mockResolvedValue({ id: SESSION });
      h.findLiveById.mockResolvedValue(space());
      h.updateOne.mockResolvedValue({ modifiedCount: 0 });
      expect((await call('DELETE', { query: { spaceId: 'space-1' } }))._getStatusCode()).toBe(200);
      expect(h.rescope).not.toHaveBeenCalled();
    });

    it('returns the remaining shares to a caller with share access', async () => {
      h.findShareAccessById.mockResolvedValue({ id: SESSION });
      h.storedSpaces = [{ spaceId: 'space-2', permissions: ['read'] }];
      const res = await call('DELETE', { query: { spaceId: 'space-1' } });
      expect(res._getJSONData()).toEqual({ spaces: h.storedSpaces });
    });

    it('does not return the other Spaces to a caller admitted only as the Space owner', async () => {
      h.findShareAccessById.mockResolvedValue(null);
      h.findLiveById.mockResolvedValue(space({ ownerUserId: 'sharer' }));
      h.exists.mockResolvedValue({ _id: SESSION });
      h.storedSpaces = [{ spaceId: 'space-2', permissions: ['read'] }];
      const res = await call('DELETE', { query: { spaceId: 'space-1' } });
      expect(res._getJSONData()).toEqual({ spaces: [] });
    });

    it('does not rescope when the removal is refused', async () => {
      h.findShareAccessById.mockResolvedValue(null);
      h.findLiveById.mockResolvedValue(space());
      h.exists.mockResolvedValue(null);
      await expect(call('DELETE', { query: { spaceId: 'space-1' } })).rejects.toThrow('Session not found');
      expect(h.rescope).not.toHaveBeenCalled();
    });

    it('removes a share named by a non-canonical id', async () => {
      h.findShareAccessById.mockResolvedValue({ id: SESSION });
      await call('DELETE', { query: { spaceId: ' SPACE-1 ' } });
      expect(h.updateOne).toHaveBeenCalledWith(
        { _id: SESSION, 'spaces.spaceId': 'space-1' },
        { $pull: { spaces: { spaceId: 'space-1' } } },
        { runValidators: true }
      );
    });

    it("lets the Space owner remove their own Space's share", async () => {
      h.findShareAccessById.mockResolvedValue(null);
      h.findLiveById.mockResolvedValue(space({ ownerUserId: 'sharer' }));
      h.exists.mockResolvedValue({ _id: SESSION });
      expect((await call('DELETE', { query: { spaceId: 'space-1' } }))._getStatusCode()).toBe(200);
      expect(h.updateOne).toHaveBeenCalled();
    });

    it('refuses a plain Space member, and a Space owner whose Space has no share there', async () => {
      h.findShareAccessById.mockResolvedValue(null);
      h.findLiveById.mockResolvedValue(space());
      h.exists.mockResolvedValue({ _id: SESSION });
      await expect(call('DELETE', { query: { spaceId: 'space-1' } })).rejects.toThrow('Session not found');
      h.findLiveById.mockResolvedValue(space({ ownerUserId: 'sharer' }));
      h.exists.mockResolvedValue(null);
      await expect(call('DELETE', { query: { spaceId: 'space-1' } })).rejects.toThrow('Session not found');
      expect(h.updateOne).not.toHaveBeenCalled();
    });
  });
});
