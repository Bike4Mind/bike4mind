// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, Handler>,
  leave: vi.fn(),
  removeMember: vi.fn(),
  remove: vi.fn(),
  rescope: vi.fn(),
  inTx: false,
}));

const chainFor = (key: string) => {
  const chain = {
    use: () => chain,
    get: () => chain,
    patch: () => chain,
    post: (fn: Handler) => ((h.handlers[`${key}:POST`] = fn), chain),
    delete: (fn: Handler) => ((h.handlers[`${key}:DELETE`] = fn), chain),
  };
  return chain;
};

let routeKey = '';
vi.mock('@server/middlewares/baseApi', () => ({ baseApi: () => chainFor(routeKey) }));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => undefined }));
vi.mock('@server/websocket/rescopeUserSubscriptions', () => ({ rescopeUserSubscriptions: h.rescope }));
vi.mock('@server/spaces/spaceAccess', () => ({ loadSpaceView: async () => ({}) }));
vi.mock('@bike4mind/server-utils/skillMarket/market', () => ({ withdrawSpaceListings: async () => undefined }));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({
  dataLakeAccessGrantRepository: { removeAllForPrincipal: async () => undefined },
}));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: {},
  orgDomainClaimRepository: {},
  spaceRepository: {},
  spaceAuditRepository: {},
  sessionRepository: { removeSpaceShares: vi.fn() },
  agentRepository: { removeSpaceShares: vi.fn() },
  inviteRepository: {},
  userRepository: {},
  withTransaction: async (fn: () => unknown) => {
    h.inTx = true;
    try {
      return await fn();
    } finally {
      h.inTx = false;
    }
  },
}));
vi.mock('@bike4mind/services', () => ({
  spaceService: { leave: h.leave, removeMember: h.removeMember, remove: h.remove },
}));

routeKey = 'leave';
await import('../leave');
routeKey = 'member';
await import('../members/[userId]');
routeKey = 'space';
await import('../index');

const run = async (key: string, query: Record<string, string>, userId = 'caller') => {
  const { req, res } = createMocks({ query });
  Object.assign(req, { user: { id: userId } });
  await h.handlers[key](req, res);
  return res;
};

describe('Space paths that end access rescope live subscriptions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.rescope.mockImplementation(async () => {
      expect(h.inTx).toBe(false);
    });
  });

  it('leave rescopes the leaving user after the leave commits', async () => {
    await run('leave:POST', { id: 's1' });
    expect(h.rescope).toHaveBeenCalledExactlyOnceWith(['caller'], undefined);
  });

  it('member removal rescopes the removed user', async () => {
    await run('member:DELETE', { id: 's1', userId: 'removed-1' });
    expect(h.rescope).toHaveBeenCalledExactlyOnceWith(['removed-1'], undefined);
  });

  it('Space delete rescopes the owner and every member captured at deletion', async () => {
    h.remove.mockResolvedValue({ id: 's1', ownerUserId: 'owner', members: [{ userId: 'm1' }, { userId: 'm2' }] });
    await run('space:DELETE', { id: 's1' });
    expect(h.rescope).toHaveBeenCalledExactlyOnceWith(['owner', 'm1', 'm2'], undefined);
  });

  it('rescopes nothing when the operation is refused', async () => {
    h.leave.mockRejectedValueOnce(new Error('no'));
    h.removeMember.mockRejectedValueOnce(new Error('no'));
    h.remove.mockRejectedValueOnce(new Error('no'));
    await expect(run('leave:POST', { id: 's1' })).rejects.toThrow('no');
    await expect(run('member:DELETE', { id: 's1', userId: 'u' })).rejects.toThrow('no');
    await expect(run('space:DELETE', { id: 's1' })).rejects.toThrow('no');
    expect(h.rescope).not.toHaveBeenCalled();
  });
});
