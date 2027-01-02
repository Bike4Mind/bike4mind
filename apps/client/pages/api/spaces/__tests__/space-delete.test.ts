// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ForbiddenError } from '@bike4mind/common';

type Handler = (req: unknown, res: unknown) => unknown;

const mocks = vi.hoisted(() => ({
  handlers: {} as Record<string, Handler>,
  remove: vi.fn(),
  withdrawSpaceListings: vi.fn(),
  removeAllForPrincipal: vi.fn(),
  removeSessionShares: vi.fn(),
  removeAgentShares: vi.fn(),
  rescope: vi.fn(),
  txRuns: 0,
  inTx: false,
}));
vi.mock('@server/middlewares/baseApi', () => {
  const chain: Record<string, unknown> = { use: () => chain };
  for (const method of ['get', 'patch', 'delete']) {
    chain[method] = (...fns: unknown[]) => {
      mocks.handlers[method] = fns[fns.length - 1] as Handler;
      return chain;
    };
  }
  return { baseApi: () => chain };
});
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: (name: string) => ({ flag: name }),
}));
vi.mock('@bike4mind/server-utils/skillMarket/market', () => ({ withdrawSpaceListings: mocks.withdrawSpaceListings }));
vi.mock('@bike4mind/database/models/ai/DataLakeAccessGrantModel', () => ({
  dataLakeAccessGrantRepository: { removeAllForPrincipal: mocks.removeAllForPrincipal },
}));
vi.mock('@server/websocket/rescopeUserSubscriptions', () => ({ rescopeUserSubscriptions: mocks.rescope }));
vi.mock('@server/spaces/spaceAccess', () => ({ loadSpaceView: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: {},
  orgDomainClaimRepository: {},
  spaceRepository: {},
  inviteRepository: {},
  sessionRepository: { removeSpaceShares: mocks.removeSessionShares },
  agentRepository: { removeSpaceShares: mocks.removeAgentShares },
  withTransaction: async (fn: () => Promise<unknown>) => {
    mocks.txRuns += 1;
    mocks.inTx = true;
    try {
      return await fn();
    } finally {
      mocks.inTx = false;
    }
  },
}));
vi.mock('@bike4mind/services', () => ({ spaceService: { remove: mocks.remove } }));

await import('@pages/api/spaces/[id]/index');

const SPACE_ID = '65a1f77bcf86cd7994390010';

const callDelete = async (id = SPACE_ID) => {
  const { req, res } = createMocks({ method: 'DELETE', query: { id } });
  (req as unknown as { user: unknown }).user = { id: 'owner1' };
  await mocks.handlers.delete(req, res);
  return res;
};

describe('DELETE /api/spaces/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.txRuns = 0;
    mocks.remove.mockResolvedValue({ id: SPACE_ID, ownerUserId: 'owner1', members: [{ userId: 'm1' }] });
    mocks.rescope.mockImplementation(async () => {
      expect(mocks.inTx).toBe(false);
    });
    mocks.withdrawSpaceListings.mockImplementation(async () => {
      expect(mocks.inTx).toBe(true);
      return 1;
    });
    mocks.removeAllForPrincipal.mockImplementation(async () => {
      expect(mocks.inTx).toBe(true);
      return 0;
    });
  });

  it('removes the notebook and agent shares held by the Space inside the transaction', async () => {
    const inTx: boolean[] = [];
    mocks.removeSessionShares.mockImplementation(async () => inTx.push(mocks.inTx));
    mocks.removeAgentShares.mockImplementation(async () => inTx.push(mocks.inTx));
    await callDelete(SPACE_ID.toUpperCase());
    expect(mocks.removeSessionShares).toHaveBeenCalledWith(SPACE_ID);
    expect(mocks.removeAgentShares).toHaveBeenCalledWith(SPACE_ID);
    expect(inTx).toEqual([true, true]);
  });

  it('removes the lake grants held by the Space inside the transaction', async () => {
    await callDelete();
    expect(mocks.removeAllForPrincipal).toHaveBeenCalledWith('space', SPACE_ID);
  });

  it('deletes the Space and withdraws its market listings in one transaction', async () => {
    const res = await callDelete();
    expect(res._getStatusCode()).toBe(204);
    expect(mocks.txRuns).toBe(1);
    expect(mocks.remove).toHaveBeenCalledWith({ id: 'owner1' }, { spaceId: SPACE_ID }, expect.anything());
    expect(mocks.withdrawSpaceListings).toHaveBeenCalledWith(SPACE_ID);
  });

  it('rescopes the owner and members after the transaction commits', async () => {
    await callDelete();
    expect(mocks.rescope).toHaveBeenCalledExactlyOnceWith(['owner1', 'm1'], undefined);
    expect(mocks.rescope).toHaveBeenCalledAfter(mocks.removeAllForPrincipal);
  });

  it('withdraws by the canonical Space id when the URL id is uppercase', async () => {
    await callDelete(SPACE_ID.toUpperCase());
    expect(mocks.remove).toHaveBeenCalledWith(
      expect.anything(),
      { spaceId: SPACE_ID.toUpperCase() },
      expect.anything()
    );
    expect(mocks.withdrawSpaceListings).toHaveBeenCalledWith(SPACE_ID);
  });

  it('fails the delete when withdrawing the listings fails', async () => {
    mocks.withdrawSpaceListings.mockRejectedValue(new Error('market down'));
    await expect(callDelete()).rejects.toThrow('market down');
  });

  it('leaves listings alone when the caller may not delete the Space', async () => {
    mocks.remove.mockRejectedValue(new ForbiddenError('Only the owner can delete a Space'));
    await expect(callDelete()).rejects.toThrow('Only the owner');
    expect(mocks.withdrawSpaceListings).not.toHaveBeenCalled();
    expect(mocks.removeAllForPrincipal).not.toHaveBeenCalled();
    expect(mocks.rescope).not.toHaveBeenCalled();
  });
});
