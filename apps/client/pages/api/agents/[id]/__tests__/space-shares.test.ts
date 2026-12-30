// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, RouteHandler>,
  baseApiOptions: undefined as unknown,
  middleware: [] as unknown[],
  findById: vi.fn(),
  findLiveById: vi.fn(),
  loadSpaceForMember: vi.fn(),
  updateOne: vi.fn(),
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
vi.mock('@bike4mind/database/models/ai/AgentModel', () => ({
  agentRepository: { findById: h.findById },
  Agent: {
    updateOne: h.updateOne,
    findById: () => ({ lean: () => Promise.resolve({ spaces: h.storedSpaces }) }),
  },
}));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({
  spaceRepository: { findLiveById: h.findLiveById },
}));
vi.mock('@server/spaces/spaceAccess', () => ({ loadSpaceForMember: h.loadSpaceForMember }));

await import('../space-shares');

const AGENT = 'agent-1';
const call = async (method: 'POST' | 'DELETE', opts: { body?: unknown; query?: Record<string, string> } = {}) => {
  const { req, res } = createMocks({
    method,
    query: { id: AGENT, ...opts.query },
    body: opts.body as Record<string, unknown>,
  });
  Object.assign(req, { user: { id: 'owner', groups: [] } });
  await h.handlers[method](req, res);
  return res;
};
const space = (fields: Record<string, unknown> = {}) => ({
  id: 'space-1',
  ownerUserId: 'space-owner',
  members: [{ userId: 'owner', role: 'member' }],
  parentOrganizationId: null,
  ...fields,
});
const agent = (fields: Record<string, unknown> = {}) => ({ id: AGENT, userId: 'owner', ...fields });

beforeEach(() => {
  vi.clearAllMocks();
  h.storedSpaces = [];
});

describe('/api/agents/[id]/space-shares', () => {
  it('is web-only and behind EnableSpaces', () => {
    expect(h.baseApiOptions).toEqual({ auth: 'jwtOnly' });
    expect(h.middleware).toContain('flag:EnableSpaces');
  });

  describe('POST', () => {
    it('lets the owner share a personal agent read-only under the canonical Space id', async () => {
      h.findById.mockResolvedValue(agent());
      h.loadSpaceForMember.mockResolvedValue(space());
      h.storedSpaces = [{ spaceId: 'space-1', permissions: ['read'] }];
      const res = await call('POST', { body: { spaceId: 'SPACE-1' } });
      expect(res._getStatusCode()).toBe(200);
      expect(h.loadSpaceForMember).toHaveBeenCalledWith(expect.objectContaining({ id: 'owner' }), 'space-1');
      expect(h.updateOne).toHaveBeenCalledWith(
        { _id: AGENT, 'spaces.spaceId': { $ne: 'space-1' } },
        { $push: { spaces: { spaceId: 'space-1', permissions: ['read'] } } },
        { runValidators: true }
      );
      expect(res._getJSONData()).toEqual({ spaces: h.storedSpaces });
    });

    it('refuses a non-owner, and a missing agent, with the same 404', async () => {
      h.findById.mockResolvedValue(agent({ userId: 'someone-else' }));
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('Agent not found');
      h.findById.mockResolvedValue(null);
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('Agent not found');
      expect(h.loadSpaceForMember).not.toHaveBeenCalled();
      expect(h.updateOne).not.toHaveBeenCalled();
    });

    it('writes nothing when the Space lookup refuses (missing, deleted or not a member)', async () => {
      h.findById.mockResolvedValue(agent());
      h.loadSpaceForMember.mockRejectedValue(new Error('Space not found'));
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('Space not found');
      expect(h.updateOne).not.toHaveBeenCalled();
    });

    it('refuses a system agent', async () => {
      h.findById.mockResolvedValue(agent({ isSystem: true }));
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('system agent');
      expect(h.updateOne).not.toHaveBeenCalled();
    });

    it('keeps an org agent inside its org', async () => {
      h.findById.mockResolvedValue(agent({ organizationId: 'org-1' }));
      h.loadSpaceForMember.mockResolvedValue(space({ parentOrganizationId: 'org-2' }));
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('inside that organization');
      h.loadSpaceForMember.mockResolvedValue(space());
      await expect(call('POST', { body: { spaceId: 'space-1' } })).rejects.toThrow('inside that organization');
      h.loadSpaceForMember.mockResolvedValue(space({ parentOrganizationId: 'org-1' }));
      expect((await call('POST', { body: { spaceId: 'space-1' } }))._getStatusCode()).toBe(200);
    });

    it('rejects a missing spaceId', async () => {
      await expect(call('POST', { body: {} })).rejects.toThrow();
      expect(h.findById).not.toHaveBeenCalled();
    });
  });

  describe('DELETE', () => {
    it('removes the share for the owner, naming a non-canonical id', async () => {
      h.findById.mockResolvedValue(agent());
      const res = await call('DELETE', { query: { spaceId: ' SPACE-1 ' } });
      expect(res._getStatusCode()).toBe(200);
      expect(h.updateOne).toHaveBeenCalledWith(
        { _id: AGENT },
        { $pull: { spaces: { spaceId: 'space-1' } } },
        { runValidators: true }
      );
    });

    it("lets the Space owner remove their own Space's share", async () => {
      h.findById.mockResolvedValue(
        agent({ userId: 'someone-else', spaces: [{ spaceId: 'space-1', permissions: ['read'] }] })
      );
      h.findLiveById.mockResolvedValue(space({ ownerUserId: 'owner' }));
      expect((await call('DELETE', { query: { spaceId: 'space-1' } }))._getStatusCode()).toBe(200);
      expect(h.updateOne).toHaveBeenCalled();
    });

    it('refuses a plain Space member, and a Space owner whose Space has no share there', async () => {
      h.findById.mockResolvedValue(
        agent({ userId: 'someone-else', spaces: [{ spaceId: 'space-1', permissions: ['read'] }] })
      );
      h.findLiveById.mockResolvedValue(space());
      await expect(call('DELETE', { query: { spaceId: 'space-1' } })).rejects.toThrow('Agent not found');
      h.findById.mockResolvedValue(agent({ userId: 'someone-else', spaces: [] }));
      h.findLiveById.mockResolvedValue(space({ ownerUserId: 'owner' }));
      await expect(call('DELETE', { query: { spaceId: 'space-1' } })).rejects.toThrow('Agent not found');
      expect(h.updateOne).not.toHaveBeenCalled();
    });
  });
});
