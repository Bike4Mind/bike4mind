import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import type { Request, Response } from 'express';

/**
 * /api/logout is per-device (issue #1194): it revokes ONLY the requesting session (`sid`) via the
 * session store and NEVER bumps tokenVersion, so other devices stay signed in. This is the security
 * fix's only production wiring, so it is asserted here directly: a normal session revokes its own
 * sid; an API-key caller and a legacy token with no sid revoke nothing; and no path bumps
 * tokenVersion (the old all-device hammer - `userService.revokeUserSessions` - must never be called).
 */

// `any` below is deliberate test-mock plumbing for the next-connect / node-mocks-http chain.
const mockRefs = vi.hoisted(() => ({
  getHandler: null as null | ((req: any, res: any) => unknown),
  isApiKey: false,
  sessionEnded: false,
  revokeSession: null as null | ReturnType<typeof vi.fn>,
  revokeUserSessions: null as null | ReturnType<typeof vi.fn>,
  updateLogoutTime: null as null | ReturnType<typeof vi.fn>,
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: any = {
    use: () => chain,
    get: (fn: any) => {
      mockRefs.getHandler = fn;
      return (req: Request, res: Response) => (mockRefs.sessionEnded ? res.status(401).json({}) : fn(req, res));
    },
  };
  return { baseApi: () => chain };
});

vi.mock('@bike4mind/database', () => ({
  userRepository: {},
  authSessionRepository: {},
  realtimeConnectionRepository: { endConnections: vi.fn().mockResolvedValue({ connectionIds: [] }) },
}));
vi.mock('@bike4mind/services', () => {
  mockRefs.revokeSession = vi.fn().mockResolvedValue({ sid: 'sid-1' });
  mockRefs.revokeUserSessions = vi.fn().mockResolvedValue(1);
  mockRefs.updateLogoutTime = vi.fn().mockResolvedValue(undefined);
  return {
    userService: {
      revokeUserSessions: mockRefs.revokeUserSessions,
      updateLogoutTime: mockRefs.updateLogoutTime,
    },
    authSessionService: {
      revokeSession: mockRefs.revokeSession,
    },
  };
});
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@server/utils/authAudit', () => ({ logAuthAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@server/middlewares/apiKeyAuth', () => ({ isApiKeyAuth: () => mockRefs.isApiKey }));

import logout from '@pages/api/logout';

function mocks(user: unknown) {
  const { req, res } = createMocks({ method: 'GET' });
  (req as any).user = user;
  return { req, res };
}

describe('GET /api/logout - per-device session revocation', () => {
  beforeEach(() => {
    mockRefs.isApiKey = false;
    mockRefs.sessionEnded = false;
    mockRefs.revokeSession?.mockClear();
    mockRefs.revokeUserSessions?.mockClear();
    mockRefs.updateLogoutTime?.mockClear();
  });

  it('revokes ONLY the requesting session and never bumps tokenVersion', async () => {
    const { req, res } = mocks({ id: 'user-1', sid: 'sid-1' });
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockRefs.revokeSession).toHaveBeenCalledWith(
      'sid-1',
      expect.objectContaining({ db: expect.objectContaining({ realtimeConnections: expect.anything() }) })
    );
    // The old all-device hammer must be gone.
    expect(mockRefs.revokeUserSessions).not.toHaveBeenCalled();
    expect(mockRefs.updateLogoutTime).toHaveBeenCalled();
  });

  it('does NOT revoke for an API-key caller (no browser session to revoke)', async () => {
    mockRefs.isApiKey = true;
    const { req, res } = mocks({ id: 'user-1', sid: 'sid-1' });
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockRefs.revokeSession).not.toHaveBeenCalled();
    // Logout time is still stamped - only the revoke is gated.
    expect(mockRefs.updateLogoutTime).toHaveBeenCalled();
  });

  it('does NOT revoke when the token carries no sid (legacy pre-session-store token)', async () => {
    const { req, res } = mocks({ id: 'user-1' });
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockRefs.revokeSession).not.toHaveBeenCalled();
    expect(mockRefs.revokeUserSessions).not.toHaveBeenCalled();
  });

  it('revokes only the impersonation session (never the customer-wide tokenVersion) when impersonating', async () => {
    const { req, res } = mocks({ id: 'customer-1', sid: 'imp-sid', impersonatedBy: 'admin-9' });
    await mockRefs.getHandler!(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockRefs.revokeSession).toHaveBeenCalledWith('imp-sid', expect.anything());
    expect(mockRefs.revokeUserSessions).not.toHaveBeenCalled();
  });

  it('ends access to passphrase pages opened in this browser', async () => {
    const { req, res } = mocks({ id: 'user-1', sid: 'sid-1' });
    req.headers.cookie = 'b4m_pg_pageA=proof; b4m_visit=v1; b4m_pg_pageB=proof';
    await mockRefs.getHandler!(req, res);
    const cookies = [res.getHeader('Set-Cookie') ?? []].flat().map(String);
    const expired = cookies.filter(cookie => cookie.includes('Max-Age=0')).map(cookie => cookie.split('=')[0]);
    expect(expired).toEqual(expect.arrayContaining(['b4m_pg_pageA', 'b4m_pg_pageB']));
    expect(expired).not.toContain('b4m_visit');
  });

  it('ends page access even when the session is already over and the sign-in check answers 401', async () => {
    mockRefs.sessionEnded = true;
    const { req, res } = mocks(undefined);
    req.headers.cookie = 'b4m_pg_pageA=proof';
    await logout(req as unknown as Request, res as unknown as Response);
    expect(res._getStatusCode()).toBe(401);
    expect(mockRefs.revokeSession).not.toHaveBeenCalled();
    expect([res.getHeader('Set-Cookie') ?? []].flat().map(String)).toEqual([
      expect.stringMatching(/^b4m_pg_pageA=; Max-Age=0; Path=\//),
    ]);
  });
});
