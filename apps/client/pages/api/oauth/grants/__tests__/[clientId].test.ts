import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';

type RouteHandler = (req: unknown, res: unknown) => unknown;

const { mockRefs, mockRevoke, mockRevokeAllForGrant, mockLogAuthAudit, mockSetCap, mockFindSpendState } = vi.hoisted(
  () => ({
    mockRefs: {
      deleteHandler: null as null | RouteHandler,
      patchHandler: null as null | RouteHandler,
    },
    mockRevoke: vi.fn(),
    mockSetCap: vi.fn(),
    mockFindSpendState: vi.fn(),
    mockRevokeAllForGrant: vi.fn(),
    mockLogAuthAudit: vi.fn().mockResolvedValue(undefined),
  })
);

vi.mock('@server/middlewares/baseApi', () => {
  type Chain = { delete: (fn: RouteHandler) => Chain; patch: (fn: RouteHandler) => Chain };
  const chain: Chain = {
    delete: fn => {
      mockRefs.deleteHandler = fn;
      return chain;
    },
    patch: fn => {
      mockRefs.patchHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: RouteHandler) => fn,
}));

vi.mock('@bike4mind/database', () => ({
  oauthGrantRepository: {
    revoke: mockRevoke,
    setMonthlySpendCap: mockSetCap,
    findSpendState: mockFindSpendState,
  },
  oauthRefreshTokenRepository: {
    revokeAllForGrant: mockRevokeAllForGrant,
  },
}));

vi.mock('@server/utils/authAudit', () => ({
  logAuthAudit: mockLogAuthAudit,
}));

import '../[clientId]';

describe('DELETE /api/oauth/grants/[clientId]', () => {
  beforeEach(() => {
    mockRevoke.mockResolvedValue({ clientId: 'client-a', userId: 'u1', revokedAt: new Date() });
    mockLogAuthAudit.mockClear();
    mockRevoke.mockClear();
    mockRevokeAllForGrant.mockClear();
  });

  it('revokes the refresh-token families before the grant itself', async () => {
    const { req, res } = createMocks({ method: 'DELETE', query: { clientId: 'client-a' } });
    req.user = { id: 'u1' };
    await mockRefs.deleteHandler!(req, res);
    expect(mockRevokeAllForGrant).toHaveBeenCalledWith('u1', 'client-a');
    expect(mockRevokeAllForGrant.mock.invocationCallOrder[0]).toBeLessThan(mockRevoke.mock.invocationCallOrder[0]);
  });

  it('leaves the grant live when the family revoke fails, so a retry repeats both', async () => {
    mockRevokeAllForGrant.mockRejectedValueOnce(new Error('db down'));
    const { req, res } = createMocks({ method: 'DELETE', query: { clientId: 'client-a' } });
    req.user = { id: 'u1' };
    await expect(mockRefs.deleteHandler!(req, res)).rejects.toThrow('db down');
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it('returns 200 and revoked:true on a successful revoke', async () => {
    const { req, res } = createMocks({ method: 'DELETE', query: { clientId: 'client-a' } });
    req.user = { id: 'u1' };
    await mockRefs.deleteHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(JSON.parse(res._getData())).toEqual({ revoked: true, clientId: 'client-a' });
  });

  it('revokes using the caller userId, not the clientId, so cross-account revocation is impossible', async () => {
    const { req, res } = createMocks({ method: 'DELETE', query: { clientId: 'client-a' } });
    req.user = { id: 'u1' };
    await mockRefs.deleteHandler!(req, res);
    expect(mockRevoke).toHaveBeenCalledWith('u1', 'client-a');
  });

  it('writes an audit log entry on a successful revoke', async () => {
    const { req, res } = createMocks({ method: 'DELETE', query: { clientId: 'client-a' } });
    req.user = { id: 'u1' };
    await mockRefs.deleteHandler!(req, res);
    expect(mockLogAuthAudit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ event: 'oauth_grant_revoked', metadata: { clientId: 'client-a' } })
    );
  });

  it('throws NotFoundError and skips the audit log when the grant does not exist for this user', async () => {
    mockRevoke.mockResolvedValue(null);
    const { req, res } = createMocks({ method: 'DELETE', query: { clientId: 'no-such-client' } });
    req.user = { id: 'u1' };
    await expect(mockRefs.deleteHandler!(req, res)).rejects.toThrow(NotFoundError);
    expect(mockLogAuthAudit).not.toHaveBeenCalled();
  });

  it('throws ForbiddenError and skips revoke when called from an impersonated session', async () => {
    const { req, res } = createMocks({ method: 'DELETE', query: { clientId: 'client-a' } });
    req.user = { id: 'u1', impersonatedBy: 'admin-id' };
    await expect(mockRefs.deleteHandler!(req, res)).rejects.toThrow(ForbiddenError);
    expect(mockRevoke).not.toHaveBeenCalled();
    expect(mockLogAuthAudit).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/oauth/grants/[clientId]', () => {
  const period = new Date().toISOString().slice(0, 7);
  const patch = async (body: unknown, user: Record<string, unknown> = { id: 'u1' }) => {
    const { req, res } = createMocks({ method: 'PATCH', query: { clientId: 'client-a' }, body });
    req.user = user;
    req.logger = { info: vi.fn() };
    await mockRefs.patchHandler!(req, res);
    return res;
  };

  beforeEach(() => {
    mockSetCap.mockReset().mockResolvedValue(true);
    mockFindSpendState.mockReset().mockResolvedValue({ monthSpend: { period, credits: 12 } });
  });

  it("sets the cap on the caller's own grant and returns this month's spend", async () => {
    const res = await patch({ monthlySpendCap: 500 });
    expect(mockSetCap).toHaveBeenCalledWith('u1', 'client-a', 500);
    expect(res._getStatusCode()).toBe(200);
    expect(JSON.parse(res._getData())).toEqual({ clientId: 'client-a', monthlySpendCap: 500, monthSpentCredits: 12 });
  });

  it('clears the cap with null', async () => {
    await patch({ monthlySpendCap: null });
    expect(mockSetCap).toHaveBeenCalledWith('u1', 'client-a', null);
  });

  it.each([[{ monthlySpendCap: 0 }], [{ monthlySpendCap: 1.5 }], [{ monthlySpendCap: 'lots' }], [{}]])(
    'rejects %j',
    async body => {
      await expect(patch(body)).rejects.toThrow();
      expect(mockSetCap).not.toHaveBeenCalled();
    }
  );

  it('answers 404 when the caller has no active grant for the client', async () => {
    mockSetCap.mockResolvedValue(false);
    await expect(patch({ monthlySpendCap: 500 })).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses while impersonating', async () => {
    await expect(patch({ monthlySpendCap: 500 }, { id: 'u1', impersonatedBy: 'admin-1' })).rejects.toBeInstanceOf(
      ForbiddenError
    );
    expect(mockSetCap).not.toHaveBeenCalled();
  });
});
