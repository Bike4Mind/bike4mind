import { describe, it, expect, vi, beforeEach } from 'vitest';
import { attachOrgApiKeyReach, attachSpaceReach } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  handler: null as null | ((req: unknown, res: unknown) => Promise<unknown>),
  searchAccessible: vi.fn(),
  refreshAgentAvatarUrls: vi.fn(),
  withSpaceReach: vi.fn(),
  findLiveById: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/auth/spaceReach', () => ({ withSpaceReach: h.withSpaceReach }));
vi.mock('@bike4mind/database/models/infra/admin/SpaceModel', () => ({
  spaceRepository: { findLiveById: h.findLiveById },
}));
vi.mock('@client/server/middlewares/baseApi', () => ({
  baseApi: () => ({
    get: (fn: (req: unknown, res: unknown) => Promise<unknown>) => {
      h.handler = fn;
      return { post: () => ({}) };
    },
  }),
}));

vi.mock('@bike4mind/database/models/ai/AgentModel', () => ({
  agentRepository: { searchAccessible: h.searchAccessible },
}));
vi.mock('@server/agents/createAgent', () => ({ createAgent: vi.fn() }));
vi.mock('@server/utils/refreshAgentAvatarUrls', () => ({ refreshAgentAvatarUrls: h.refreshAgentAvatarUrls }));

await import('../index');

const OWNER_ONLY_FIELDS = {
  systemPrompt: 'secret prompt',
  currentCredits: 500,
  memoryJournal: [{ id: 'm1' }],
  worldMemory: [{ id: 'w1' }],
  pendingMessages: [{ id: 'p1' }],
  tavernSessionId: 'session-1',
};

describe('GET /api/agents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.refreshAgentAvatarUrls.mockImplementation(async (agents: unknown[]) => agents);
    h.withSpaceReach.mockImplementation(async (user: unknown) => user);
    h.searchAccessible.mockResolvedValue({
      data: [
        { id: 'mine', userId: 'viewer', ...OWNER_ONLY_FIELDS },
        {
          id: 'shared',
          userId: 'other',
          name: 'Shared',
          ...OWNER_ONLY_FIELDS,
          users: [{ userId: 'viewer', permissions: ['read'] }],
        },
      ],
      total: 2,
    });
  });

  it("returns shared agents through the viewer allowlist, keeping the caller's own whole", async () => {
    const json = vi.fn();
    await h.handler!({ user: { id: 'viewer' }, query: {} }, { json });

    const { data, total } = json.mock.calls[0][0];
    expect(total).toBe(2);
    expect(data[0]).toEqual({ id: 'mine', userId: 'viewer', ...OWNER_ONLY_FIELDS });
    expect(data[1]).toMatchObject({ id: 'shared', name: 'Shared' });
    for (const field of Object.keys(OWNER_ONLY_FIELDS)) expect(data[1]).not.toHaveProperty(field);
    expect(data[1]).not.toHaveProperty('users');
    expect(data[1]).not.toHaveProperty('userId');
  });

  // A shared viewer must not be able to sort by the redacted field to learn its order.
  it('falls back to a safe sort when given an unknown orderBy', async () => {
    const json = vi.fn();
    await h.handler!({ user: { id: 'viewer' }, query: { orderBy: 'tavernSessionId' } }, { json });

    expect(h.searchAccessible).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'viewer' }),
      '',
      {},
      { page: 1, limit: 10 },
      { by: 'updatedAt', direction: 'desc' }
    );
  });

  // An allowed field must still reach the repository, so the allow-list cannot quietly ignore a caller's sort.
  it.each(['createdAt', 'name'])('passes an allowed orderBy %s through to the sort', async orderBy => {
    const json = vi.fn();
    await h.handler!({ user: { id: 'viewer' }, query: { orderBy, orderDirection: 'asc' } }, { json });

    expect(h.searchAccessible).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'viewer' }),
      '',
      {},
      { page: 1, limit: 10 },
      { by: orderBy, direction: 'asc' }
    );
  });

  describe('Space reach', () => {
    const reached = () => attachSpaceReach({ id: 'viewer', groups: [] }, { spaceIds: ['s1'], organizationIds: [] });
    const spaceRow = { spaceId: 's1', permissions: ['read'] };

    it('resolves reach for the viewer and lists with it', async () => {
      const user = reached();
      h.withSpaceReach.mockResolvedValue(user);
      h.searchAccessible.mockResolvedValue({ data: [], total: 0 });
      await h.handler!({ user: { id: 'viewer' }, query: {} }, { json: vi.fn() });
      expect(h.withSpaceReach).toHaveBeenCalledWith({ id: 'viewer' });
      expect(h.searchAccessible.mock.calls[0][0]).toBe(user);
    });

    it('labels an agent reached only through a Space in the viewer reach', async () => {
      h.withSpaceReach.mockResolvedValue(reached());
      h.findLiveById.mockResolvedValue({ id: 's1', name: 'Design' });
      h.searchAccessible.mockResolvedValue({
        data: [
          { id: 'via-space', userId: 'other', name: 'A', spaces: [spaceRow] },
          {
            id: 'also-direct',
            userId: 'other',
            name: 'B',
            spaces: [spaceRow],
            users: [{ userId: 'viewer', permissions: ['read'] }],
          },
          { id: 'mine', userId: 'viewer', name: 'C', spaces: [spaceRow] },
          { id: 'other-space', userId: 'other', name: 'D', spaces: [{ spaceId: 's9', permissions: ['read'] }] },
        ],
        total: 4,
      });
      const json = vi.fn();
      await h.handler!({ user: { id: 'viewer' }, query: {} }, { json });
      const byId = Object.fromEntries(json.mock.calls[0][0].data.map((a: { id: string }) => [a.id, a]));
      expect(byId['via-space'].sharedViaSpace).toEqual({ id: 's1', name: 'Design' });
      expect(byId['also-direct'].sharedViaSpace).toBeUndefined();
      expect(byId['mine'].sharedViaSpace).toBeUndefined();
      expect(byId['other-space'].sharedViaSpace).toBeUndefined();
      expect(h.findLiveById).toHaveBeenCalledTimes(1);
    });

    it("counts an org API key's granted group as a direct reach, so no Space label", async () => {
      const viewer = attachOrgApiKeyReach(reached(), {
        organizationId: 'org-1',
        readGroupIds: ['g1'],
        dataLakeOrgIds: [],
      } as never);
      h.withSpaceReach.mockResolvedValue(viewer);
      h.findLiveById.mockResolvedValue({ id: 's1', name: 'Design' });
      h.searchAccessible.mockResolvedValue({
        data: [
          {
            id: 'via-key-group',
            userId: 'other',
            name: 'A',
            spaces: [spaceRow],
            groups: [{ groupId: 'g1', permissions: ['read'] }],
          },
          { id: 'via-space', userId: 'other', name: 'B', spaces: [spaceRow] },
        ],
        total: 2,
      });
      const json = vi.fn();
      await h.handler!({ user: { id: 'viewer' }, query: {} }, { json });
      const byId = Object.fromEntries(json.mock.calls[0][0].data.map((a: { id: string }) => [a.id, a]));
      expect(byId['via-key-group'].sharedViaSpace).toBeUndefined();
      expect(byId['via-space'].sharedViaSpace).toEqual({ id: 's1', name: 'Design' });
    });

    it('labels nothing without reach', async () => {
      h.searchAccessible.mockResolvedValue({
        data: [{ id: 'via-space', userId: 'other', name: 'A', spaces: [spaceRow] }],
        total: 1,
      });
      const json = vi.fn();
      await h.handler!({ user: { id: 'viewer' }, query: {} }, { json });
      expect(json.mock.calls[0][0].data[0].sharedViaSpace).toBeUndefined();
      expect(h.findLiveById).not.toHaveBeenCalled();
    });
  });
});
