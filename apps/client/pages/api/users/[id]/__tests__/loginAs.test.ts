import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mockLoginAs, mockIssueSession, mockRecord, mockDeny, mockSetRefreshCookie, mockSetAdminReturnCookie } =
  vi.hoisted(() => ({
    mockLoginAs: vi.fn(),
    mockIssueSession: vi.fn(),
    mockRecord: vi.fn(),
    mockDeny: vi.fn(),
    mockSetRefreshCookie: vi.fn(),
    mockSetAdminReturnCookie: vi.fn(),
  }));

// adminApi stays real: the permission guard it installs is part of what is under test.
const route = vi.hoisted(() => ({ guard: null as null | ((req: unknown, res: unknown, next: () => void) => void) }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: any = {
      use: (guard: (req: unknown, res: unknown, next: () => void) => void) => {
        route.guard = guard;
        return chain;
      },
      post: (fn: any) => fn,
    };
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: any) => fn }));
const txEvents: string[] = [];
const { mockPolicy, mockFindById, mockFindFresh, mockRequestApproval, mockRedeem, mockFindRoles } = vi.hoisted(() => ({
  mockFindFresh: vi.fn(),
  mockFindRoles: vi.fn(),
  mockPolicy: vi.fn(),
  mockFindById: vi.fn(),
  mockRequestApproval: vi.fn(),
  mockRedeem: vi.fn(),
}));
vi.mock('@server/admin/approvals/service', () => ({
  getApprovalPolicy: () => mockPolicy(),
  requestApproval: (...a: unknown[]) => mockRequestApproval(...a),
  redeemApproval: (...a: unknown[]) => mockRedeem(...a),
}));
vi.mock('@bike4mind/database', () => ({
  userRepository: {
    findById: (...a: unknown[]) => mockFindById(...a),
    findByIdWithMfaSecrets: (...a: unknown[]) => mockFindFresh(...a),
  },
  adminRoleRepository: { findByIds: (...a: unknown[]) => mockFindRoles(...a) },
  SupportAccess: { create: vi.fn().mockResolvedValue([]) },
  withTransaction: async (fn: () => Promise<unknown>) => {
    txEvents.push('tx:start');
    const result = await fn();
    txEvents.push('tx:end');
    return result;
  },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  userRepository: {
    findById: (...a: unknown[]) => mockFindById(...a),
    findByIdWithMfaSecrets: (...a: unknown[]) => mockFindFresh(...a),
  },
}));
vi.mock('@bike4mind/database/models/infra/admin/AdminRoleModel', () => ({
  adminRoleRepository: { findByIds: (...a: unknown[]) => mockFindRoles(...a) },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: (...a: unknown[]) => mockRecord(...a),
  denySelfAdminAction: (...a: unknown[]) => mockDeny(...a),
}));
vi.mock('@bike4mind/services', () => ({
  adminService: { loginAs: (...a: unknown[]) => mockLoginAs(...a) },
}));
vi.mock('@bike4mind/auth/mfaService', () => ({
  userHasTotpConfigured: (user: { mfa?: { totpEnabled?: boolean } }) => !!user?.mfa?.totpEnabled,
  verifyMFA: vi.fn().mockResolvedValue({ verified: true }),
  isUserLockedOut: () => false,
  getLockoutTimeRemaining: () => 0,
  recordFailedMfaAttempt: vi.fn(),
}));
vi.mock('@server/auth/issueSession', () => ({
  issueSessionForRequest: (...a: unknown[]) => mockIssueSession(...a),
}));
vi.mock('@bike4mind/server-utils/auth/refreshCookie', () => ({
  readRefreshCookie: () => 'admin-refresh',
  setRefreshCookie: (...a: unknown[]) => mockSetRefreshCookie(...a),
  setAdminReturnCookie: (...a: unknown[]) => mockSetAdminReturnCookie(...a),
}));

import { ForbiddenError, HTTPError, hasAdminPermission } from '@bike4mind/common';
import { httpErrorToResponse } from '@server/middlewares/errorHandler';
import { ADMIN_ACTION_REASON_MISSING_MESSAGE } from '@bike4mind/server-utils/utils/adminAudit';
import handler from '../loginAs';

const REASON = 'Reproducing a customer ticket';

const post = (body: Record<string, unknown>, id = 'target1') => {
  const { req, res } = createMocks({ method: 'POST', query: { id }, body });
  (req as any).user = { id: 'admin1', name: 'Admin', email: 'a@example.com', isAdmin: true };
  (req as any).logger = { info: vi.fn() };
  return { req, res };
};

describe('POST /api/users/:id/loginAs - respond() boundary', () => {
  beforeEach(() => {
    txEvents.length = 0;
    mockPolicy.mockReset().mockResolvedValue({ enabled: false, expiryHours: 24 });
    mockFindById.mockReset().mockResolvedValue({ id: 'target1', name: 'Target', isAdmin: false });
    mockRequestApproval.mockReset().mockResolvedValue({ approvalId: 'appr1', status: 'pending', expiresAt: 'later' });
    mockRedeem.mockReset();
    mockLoginAs.mockReset().mockResolvedValue({ id: 'target1', name: 'Target', notInSchema: 'x' });
    mockIssueSession
      .mockReset()
      .mockResolvedValue({ accessToken: 'tok', refreshToken: 'target-refresh', sid: 'sid-1' });
    mockRecord.mockReset().mockResolvedValue(null);
    mockSetRefreshCookie.mockReset();
    mockSetAdminReturnCookie.mockReset();
    mockDeny.mockReset().mockImplementation(async () => {
      throw new ForbiddenError('Admins cannot perform this action on their own account.');
    });
  });

  it('returns impersonating, the access token and the target user, stripping an undeclared key', async () => {
    const { req, res } = post({ mfaToken: '123456', reason: REASON });
    await (handler as any)(req, res);

    expect(res._getStatusCode()).toBe(200);
    const json = res._getJSONData();
    expect(json.impersonating).toBe(true);
    expect(json.accessToken).toBe('tok');
    expect(json.user).toMatchObject({ id: 'target1', name: 'Target' });
    expect(json.user).not.toHaveProperty('notInSchema');
  });

  it.each([
    ['missing', undefined],
    ['too short', ' abc '],
    ['too long', 'x'.repeat(501)],
  ])('answers 400 before logging in as anyone when the reason is %s', async (_label, reason) => {
    const { req, res } = post({ mfaToken: '123456', reason });

    await expect((handler as any)(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(mockLoginAs).not.toHaveBeenCalled();
    expect(mockIssueSession).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('tells a stale tab to reload when the request carries no reason key', async () => {
    const { req, res } = post({ mfaToken: '123456' });

    const invokeHandler = handler as unknown as (request: typeof req, response: typeof res) => Promise<void>;
    const error = await invokeHandler(req, res).catch((error: unknown) => error);
    if (!(error instanceof HTTPError)) throw error;
    const { status, body } = httpErrorToResponse(error, undefined);

    expect(status).toBe(400);
    expect(body.error).toMatch(/reload/i);
    expect(body.error).toBe(ADMIN_ACTION_REASON_MISSING_MESSAGE);
    expect(mockLoginAs).not.toHaveBeenCalled();
  });

  it('denies impersonating yourself with a 403 and a user.impersonation.denied entry', async () => {
    const { req, res } = post({ mfaToken: '123456', reason: REASON }, 'admin1');

    await expect((handler as any)(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockDeny).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.impersonation.denied', attempted: 'user.impersonation.started' })
    );
    expect(mockLoginAs).not.toHaveBeenCalled();
    expect(mockIssueSession).not.toHaveBeenCalled();
  });

  it('denies a self-impersonation with no reason as a 403, not a 400, and records the denial', async () => {
    const { req, res } = post({ mfaToken: '123456' }, 'admin1');

    await expect((handler as any)(req, res)).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockDeny).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.impersonation.denied', attempted: 'user.impersonation.started' })
    );
    expect(mockLoginAs).not.toHaveBeenCalled();
  });

  it('issues the session inside the transaction and records user.impersonation.started with the sid and reason', async () => {
    mockIssueSession.mockImplementation(async () => {
      txEvents.push('issue');
      return { accessToken: 'tok', refreshToken: 'target-refresh', sid: 'sid-1' };
    });
    mockRecord.mockImplementation(async () => {
      txEvents.push('record');
      return null;
    });
    const { req, res } = post({ mfaToken: '123456', reason: `  ${REASON}  ` });

    await (handler as any)(req, res);

    expect(txEvents).toEqual(['tx:start', 'issue', 'record', 'tx:end']);
    expect(mockIssueSession).toHaveBeenCalledWith(
      expect.anything(),
      'target1',
      expect.objectContaining({ createdVia: 'impersonation', impersonatedBy: 'admin1' })
    );
    expect(mockRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.impersonation.started',
        target: expect.objectContaining({ kind: 'user', id: 'target1' }),
        reason: REASON,
        related: { impersonationSessionId: 'sid-1' },
      })
    );
  });

  it('sets the refresh and admin return cookies only after the commit', async () => {
    mockRecord.mockImplementation(async () => {
      expect(mockSetRefreshCookie).not.toHaveBeenCalled();
      return null;
    });
    const { req, res } = post({ mfaToken: '123456', reason: REASON });

    await (handler as any)(req, res);

    expect(mockSetRefreshCookie).toHaveBeenCalledWith(res, 'target-refresh');
    expect(mockSetAdminReturnCookie).toHaveBeenCalledWith(res, 'admin-refresh');
  });

  it('sets no cookies and fails when the audit write fails', async () => {
    mockRecord.mockRejectedValue(new Error('audit down'));
    const { req, res } = post({ mfaToken: '123456', reason: REASON });

    await expect((handler as any)(req, res)).rejects.toThrow('audit down');
    expect(mockSetRefreshCookie).not.toHaveBeenCalled();
    expect(mockSetAdminReturnCookie).not.toHaveBeenCalled();
  });
});

describe('POST /api/users/:id/loginAs - target role permissions', () => {
  const ROLE_ID = 'a'.repeat(24);

  const impersonate = async (target: Record<string, unknown>) => {
    mockLoginAs.mockResolvedValueOnce({
      id: 'target1',
      name: 'Target',
      isAdmin: false,
      adminPermissions: [],
      ...target,
    });
    const { req, res } = post({ mfaToken: '123456', reason: REASON });
    const invoke = handler as unknown as (request: typeof req, response: typeof res) => Promise<void>;
    await invoke(req, res);
    expect(res._getStatusCode()).toBe(200);
    return res._getJSONData().user;
  };

  beforeEach(() => {
    txEvents.length = 0;
    mockPolicy.mockReset().mockResolvedValue({ enabled: false, expiryHours: 24 });
    mockFindRoles.mockReset();
    mockLoginAs.mockReset();
    mockIssueSession
      .mockReset()
      .mockResolvedValue({ accessToken: 'tok', refreshToken: 'target-refresh', sid: 'sid-1' });
    mockRecord.mockReset().mockResolvedValue(null);
    mockSetRefreshCookie.mockReset();
    mockSetAdminReturnCookie.mockReset();
  });

  it('carries a role-only permission of the impersonated target on the response user', async () => {
    mockFindRoles.mockResolvedValue([{ permissions: ['support:read'] }]);

    const user = await impersonate({ adminRoleIds: [ROLE_ID] });

    expect(mockFindRoles).toHaveBeenCalledWith([ROLE_ID]);
    expect(user.roleAdminPermissions).toEqual(['support:read']);
    expect(hasAdminPermission(user, 'support:read')).toBe(true);
    expect(hasAdminPermission(user, 'users:delete')).toBe(false);
  });

  it('refuses the permission on the next call once the role is removed from the target', async () => {
    mockFindRoles.mockResolvedValue([{ permissions: ['support:read'] }]);

    const before = await impersonate({ adminRoleIds: [ROLE_ID] });
    const after = await impersonate({ adminRoleIds: [] });

    expect(hasAdminPermission(before, 'support:read')).toBe(true);
    expect(after.roleAdminPermissions).toEqual([]);
    expect(hasAdminPermission(after, 'support:read')).toBe(false);
    expect(mockFindRoles).toHaveBeenCalledTimes(1);
  });

  it('grants nothing for a deleted role id', async () => {
    mockFindRoles.mockResolvedValue([]);

    const user = await impersonate({ adminRoleIds: [ROLE_ID] });

    expect(user.roleAdminPermissions).toEqual([]);
    expect(hasAdminPermission(user, 'support:read')).toBe(false);
  });

  it('grants nothing for a malformed role id and never queries the roles', async () => {
    const user = await impersonate({ adminRoleIds: ['not-an-id'] });

    expect(user.roleAdminPermissions).toEqual([]);
    expect(mockFindRoles).not.toHaveBeenCalled();
  });

  it('aborts before the session is minted or the start is audited when the role lookup fails', async () => {
    mockFindRoles.mockRejectedValue(new Error('roles unavailable'));
    mockLoginAs.mockResolvedValueOnce({ id: 'target1', name: 'Target', isAdmin: false, adminRoleIds: [ROLE_ID] });
    const { req, res } = post({ mfaToken: '123456', reason: REASON });
    const invoke = handler as unknown as (request: typeof req, response: typeof res) => Promise<void>;

    await expect(invoke(req, res)).rejects.toThrow('roles unavailable');

    expect(mockIssueSession).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
    expect(mockSetRefreshCookie).not.toHaveBeenCalled();
  });
});

describe('POST /api/users/:id/loginAs - admin targets need approval', () => {
  const approval = {
    id: 'appr1',
    requestedBy: { id: 'admin1', name: 'Admin', email: 'a@example.com', selfIds: ['admin1'] },
  };

  beforeEach(() => {
    txEvents.length = 0;
    mockPolicy.mockReset().mockResolvedValue({ enabled: true, expiryHours: 24 });
    mockFindById.mockReset().mockResolvedValue({ id: 'target1', name: 'Target Admin', isAdmin: true });
    mockRequestApproval.mockReset().mockResolvedValue({ approvalId: 'appr1', status: 'pending', expiresAt: 'later' });
    mockRedeem.mockReset().mockResolvedValue(approval);
    mockLoginAs.mockReset().mockResolvedValue({ id: 'target1', name: 'Target Admin' });
    mockIssueSession
      .mockReset()
      .mockResolvedValue({ accessToken: 'tok', refreshToken: 'target-refresh', sid: 'sid-1' });
    mockRecord.mockReset().mockResolvedValue(null);
    mockSetRefreshCookie.mockReset();
    mockSetAdminReturnCookie.mockReset();
  });

  it('answers 202 with a pending request after the admin and MFA check, minting no session', async () => {
    const order: string[] = [];
    mockLoginAs.mockImplementation(async () => {
      order.push('loginAs');
      return { id: 'target1', name: 'Target Admin' };
    });
    mockRequestApproval.mockImplementation(async () => {
      order.push('request');
      return { approvalId: 'appr1', status: 'pending', expiresAt: 'later' };
    });
    const { req, res } = post({ mfaToken: '123456', reason: REASON });
    await (handler as any)(req, res);

    expect(res._getStatusCode()).toBe(202);
    expect(res._getJSONData()).toMatchObject({ approvalId: 'appr1', status: 'pending' });
    expect(mockRequestApproval).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'user.impersonate_admin',
        params: { targetUserId: 'target1' },
        requiredPermission: 'users:impersonate',
        requiresFullAdmin: true,
        reason: REASON,
      }),
      expect.anything()
    );
    expect(order).toEqual(['loginAs', 'request']);
    expect(mockIssueSession).not.toHaveBeenCalled();
    expect(mockSetRefreshCookie).not.toHaveBeenCalled();
  });

  it('stores no request when the admin or MFA check refuses the caller', async () => {
    mockLoginAs.mockRejectedValue(new ForbiddenError('Admin privileges required'));
    const { req, res } = post({ mfaToken: '123456', reason: REASON });

    await expect((handler as any)(req, res)).rejects.toThrow('Admin privileges required');
    expect(mockRequestApproval).not.toHaveBeenCalled();
  });

  it('gates a delegated admin target too', async () => {
    mockFindById.mockResolvedValue({ id: 'target1', isAdmin: false, adminPermissions: ['support:read'] });
    const { req, res } = post({ mfaToken: '123456', reason: REASON });
    await (handler as any)(req, res);
    expect(res._getStatusCode()).toBe(202);
  });

  it('redeems the approval after the MFA check and records it on the started entry', async () => {
    const order: string[] = [];
    mockLoginAs.mockImplementation(async () => {
      order.push('loginAs');
      return { id: 'target1', name: 'Target Admin' };
    });
    mockRedeem.mockImplementation(async () => {
      order.push('redeem');
      txEvents.push('redeem');
      return approval;
    });
    const { req, res } = post({ mfaToken: '123456', reason: REASON, approvalId: 'appr1' });
    await (handler as any)(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(order).toEqual(['loginAs', 'redeem']);
    // Spent inside the transaction that mints the session, so a failed mint leaves it unspent.
    expect(txEvents).toEqual(['tx:start', 'redeem', 'tx:end']);
    expect(mockRedeem).toHaveBeenCalledWith(req, 'appr1', 'user.impersonate_admin', { targetUserId: 'target1' });
    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'user.impersonation.started',
        details: expect.objectContaining({ approval: expect.objectContaining({ id: 'appr1' }) }),
      })
    );
    expect(mockSetRefreshCookie).toHaveBeenCalledWith(res, 'target-refresh');
  });

  it.each([
    ['another admin', new ForbiddenError('Only the admin who requested this can use the approval.')],
    ['a used approval', new HTTPError(409, 'This approval was already used or has expired.')],
    ['an expired approval', new HTTPError(410, 'This approval request has expired.')],
  ])('mints no session when redeeming %s fails', async (_label, error) => {
    mockRedeem.mockRejectedValue(error);
    const { req, res } = post({ mfaToken: '123456', reason: REASON, approvalId: 'appr1' });

    await expect((handler as any)(req, res)).rejects.toBe(error);
    expect(mockIssueSession).not.toHaveBeenCalled();
    expect(mockSetRefreshCookie).not.toHaveBeenCalled();
    expect(mockSetAdminReturnCookie).not.toHaveBeenCalled();
  });

  it('runs a non-admin target immediately, ignoring a stray approvalId', async () => {
    mockFindById.mockResolvedValue({ id: 'target1', name: 'Target', isAdmin: false });
    const { req, res } = post({ mfaToken: '123456', reason: REASON, approvalId: 'appr1' });
    await (handler as any)(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(mockRedeem).not.toHaveBeenCalled();
  });

  it('skips the target lookup entirely while approvals are off', async () => {
    mockPolicy.mockResolvedValue({ enabled: false, expiryHours: 24 });
    const { req, res } = post({ mfaToken: '123456', reason: REASON });
    await (handler as any)(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(mockFindById).not.toHaveBeenCalled();
    expect(mockRequestApproval).not.toHaveBeenCalled();
  });
});

describe('impersonation target role changes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPolicy.mockResolvedValue({ enabled: true, expiryHours: 24 });
    mockFindById.mockReset().mockResolvedValue({ id: 'target1', isAdmin: false });
    mockLoginAs.mockReset().mockResolvedValue({ id: 'target1', name: 'Target', isAdmin: false });
    mockIssueSession.mockReset().mockResolvedValue({ accessToken: 'tok', refreshToken: 'refresh', sid: 'sid-1' });
    mockRequestApproval.mockReset().mockResolvedValue({ approvalId: 'appr1', status: 'pending', expiresAt: 'later' });
    mockRecord.mockReset().mockResolvedValue(null);
  });

  it('requests approval when the verified target gained admin access during MFA', async () => {
    mockLoginAs.mockResolvedValue({ id: 'target1', name: 'Target', isAdmin: true });
    const { req, res } = post({ mfaToken: '123456', reason: REASON });
    const invoke = handler as unknown as (request: typeof req, response: typeof res) => Promise<void>;

    await invoke(req, res);

    expect(res._getStatusCode()).toBe(202);
    expect(mockRequestApproval).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ action: 'user.impersonate_admin' }),
      expect.anything()
    );
    expect(mockIssueSession).not.toHaveBeenCalled();
    expect((req as unknown as { logger: { info: unknown } }).logger.info).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'target1', isAdmin: true },
    { id: 'target1', isAdmin: false, adminPermissions: ['support:read'] },
  ])('refuses a newly privileged target before minting the session', async target => {
    mockFindById.mockResolvedValueOnce({ id: 'target1', isAdmin: false }).mockResolvedValue(target);
    const { req, res } = post({ mfaToken: '123456', reason: REASON });
    const invoke = handler as unknown as (request: typeof req, response: typeof res) => Promise<void>;

    await expect(invoke(req, res)).rejects.toMatchObject({ statusCode: 409 });
    expect(mockIssueSession).not.toHaveBeenCalled();
    expect(mockSetRefreshCookie).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });
});

describe('POST /api/users/:id/loginAs - delegated users:impersonate', () => {
  const delegate = { id: 'd1', name: 'Delegate', email: 'd@example.com', isAdmin: false, mfa: { totpEnabled: true } };
  const run = (
    user: Record<string, unknown>,
    body: Record<string, unknown> = { mfaToken: '123456', reason: REASON },
    targetId = 'target1'
  ) => {
    const { req, res } = post(body, targetId);
    Object.assign(req, { user });
    const call = (async () => {
      route.guard!(req, res, () => {});
      return (handler as unknown as (r: unknown, s: unknown) => Promise<unknown>)(req, res);
    })();
    return { res, call };
  };

  beforeEach(async () => {
    txEvents.length = 0;
    const { loginAs } = await import('../../../../../../../b4m-core/services/src/adminService/loginAs');
    mockPolicy.mockReset().mockResolvedValue({ enabled: true, expiryHours: 24 });
    mockFindById.mockReset().mockResolvedValue({ id: 'target1', name: 'Target', isAdmin: false });
    mockFindFresh
      .mockReset()
      .mockImplementation(async () => ({ ...delegate, adminPermissions: ['users:impersonate'] }));
    mockRequestApproval.mockReset();
    mockRedeem.mockReset();
    mockRecord.mockReset().mockResolvedValue(null);
    mockIssueSession
      .mockReset()
      .mockResolvedValue({ accessToken: 'tok', refreshToken: 'target-refresh', sid: 'sid-1' });
    mockLoginAs.mockReset().mockImplementation((...a: Parameters<typeof loginAs>) => loginAs(...a));
  });

  it('refuses a delegate without users:impersonate before anything runs', async () => {
    const { call } = run({ ...delegate, adminPermissions: ['support:read'] });
    await expect(call).rejects.toMatchObject({ statusCode: 403, message: 'Missing permission: users:impersonate' });
    expect(mockLoginAs).not.toHaveBeenCalled();
  });

  it('lets a delegate with the permission start a session on a non-admin target', async () => {
    const { res, call } = run({ ...delegate, adminPermissions: ['users:impersonate'] });
    await call;
    expect(res._getStatusCode()).toBe(200);
    expect(mockIssueSession).toHaveBeenCalled();
  });

  it('refuses a delegate on an admin target and never stores an approval request', async () => {
    mockFindById.mockResolvedValue({ id: 'target1', name: 'Target Admin', isAdmin: true });
    const { call } = run({ ...delegate, adminPermissions: ['users:impersonate'] });
    await expect(call).rejects.toMatchObject({ statusCode: 403 });
    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(mockIssueSession).not.toHaveBeenCalled();
  });

  it('audits a delegate impersonating themselves as a denial', async () => {
    mockDeny.mockReset().mockImplementation(async () => {
      throw new ForbiddenError('Admins cannot perform this action on their own account.');
    });
    const { call } = run(
      { ...delegate, adminPermissions: ['users:impersonate'] },
      { mfaToken: '123456', reason: REASON },
      'd1'
    );
    await expect(call).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockDeny).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.impersonation.denied', attempted: 'user.impersonation.started' })
    );
    expect(mockLoginAs).not.toHaveBeenCalled();
  });

  it('still answers 202 for a full admin on an admin target', async () => {
    mockFindById.mockResolvedValue({ id: 'target1', name: 'Target Admin', isAdmin: true });
    mockFindFresh.mockResolvedValue({ id: 'admin1', isAdmin: true, mfa: { totpEnabled: true } });
    mockRequestApproval.mockResolvedValue({ approvalId: 'appr1', status: 'pending', expiresAt: 'later' });
    const { res, call } = run({ id: 'admin1', name: 'Admin', isAdmin: true, mfa: { totpEnabled: true } });
    await call;
    expect(res._getStatusCode()).toBe(202);
    expect(mockRequestApproval).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ requiresFullAdmin: true }),
      expect.anything()
    );
  });
});
