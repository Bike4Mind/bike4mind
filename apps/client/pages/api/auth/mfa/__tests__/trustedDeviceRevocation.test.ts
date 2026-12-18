import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

// Trusts are deliberately not keyed on tokenVersion, so nothing revokes them implicitly.
// These cases pin the two remediation paths that MUST drop them explicitly: a user
// turning MFA off (no second factor left to skip) and an admin force-resetting a
// compromised user's MFA (the attacker's cookie would otherwise outlive the reset).

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    type Handler = (req: unknown, res: unknown, next?: () => void) => unknown;
    let guard: Handler | undefined;
    const chain = {
      use: (fn: Handler) => ((guard = fn), chain),
      post: (fn: Handler) => async (req: unknown, res: unknown) => {
        guard?.(req, res, () => {});
        return fn(req, res);
      },
    };
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: any) => fn }));

const mockLogAuthAudit = vi.fn((..._args: any[]) => Promise.resolve());
vi.mock('@server/utils/authAudit', () => ({ logAuthAudit: (...a: any[]) => mockLogAuthAudit(...a) }));

const mockClearCookie = vi.fn();
vi.mock('@server/auth/trustedDevice', () => ({ clearTrustedDeviceCookie: (...a: any[]) => mockClearCookie(...a) }));

const mockRevokeAllForUser = vi.fn();
const mockFindById = vi.fn();
const mockRemovePasskeys = vi.fn();
vi.mock('@bike4mind/auth/mfaService/utils', async importOriginal => {
  const root = await import('@bike4mind/services');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    userHasMFAConfigured: root.mfaService.userHasMFAConfigured,
  };
});
vi.mock('@bike4mind/database/models/auth/AuthSessionModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    authSessionRepository: root.authSessionRepository,
  };
});
vi.mock('@bike4mind/database/models/auth/PasskeyCredentialModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    passkeyCredentialRepository: root.passkeyCredentialRepository,
  };
});
vi.mock('@bike4mind/database', () => ({
  realtimeConnectionRepository: { endConnections: vi.fn().mockResolvedValue({ connectionIds: [] }) },
  userRepository: { findById: (...a: any[]) => mockFindById(...a) },
  adminSettingsRepository: { findBySettingName: vi.fn(() => Promise.resolve(null)) },
  authSessionRepository: {},
  trustedDeviceRepository: { revokeAllForUser: (...a: any[]) => mockRevokeAllForUser(...a) },
  passkeyCredentialRepository: { removeAllForUser: (...a: any[]) => mockRemovePasskeys(...a) },
  withTransaction: (fn: () => unknown) => fn(),
}));
// parseAdminActionReason and isSameUserId stay real; the audit write needs a database, so it is stubbed.
vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: vi.fn().mockResolvedValue(null),
}));

const mockDisableMFA = vi.fn();
const mockForceResetMFA = vi.fn();
const mockCanDisable = vi.fn(() => true);
vi.mock('@bike4mind/services', () => ({
  mfaService: {
    userHasMFAConfigured: (user: { mfa?: { totpEnabled?: boolean; passkeyEnabled?: boolean } }) =>
      !!user?.mfa?.totpEnabled || !!user?.mfa?.passkeyEnabled,
    disableMFA: (...a: any[]) => mockDisableMFA(...a),
    forceResetMFA: (...a: any[]) => mockForceResetMFA(...a),
    userCanDisableMFA: () => mockCanDisable(),
  },
  userService: { revokeUserSessions: vi.fn(() => Promise.resolve()) },
}));

const mockReadEnforceMfa = vi.fn(() => Promise.resolve(false));
vi.mock('@server/auth/signInSecondFactor', () => ({ readEnforceMfa: () => mockReadEnforceMfa() }));

vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  redactUserSecretsForSelf: (user: unknown) => user,
}));

import disableHandler from '@pages/api/auth/mfa/disable';
import forceResetHandler from '@pages/api/auth/mfa/force-reset';

const makeReqRes = (user: unknown, body?: unknown) => {
  const { req, res } = createMocks({ method: 'POST' });
  (req as any).user = user;
  (req as any).body = body ?? {};
  (req as any).logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { req, res };
};

const revokedEvents = () =>
  mockLogAuthAudit.mock.calls.filter(([, payload]: any[]) => payload.event === 'trusted_device_revoked');
const passkeyRemovedEvents = () =>
  mockLogAuthAudit.mock.calls.filter(([, payload]: any[]) => payload.event === 'passkey_removed');

beforeEach(() => {
  vi.clearAllMocks();
  mockRevokeAllForUser.mockResolvedValue(2);
  mockRemovePasskeys.mockResolvedValue(1);
});

describe('/api/auth/mfa/disable', () => {
  beforeEach(() => {
    mockFindById.mockResolvedValue({ id: 'user-1', mfa: { totpEnabled: true } });
    mockDisableMFA.mockResolvedValue({ success: true });
    mockCanDisable.mockReturnValue(true);
  });

  it('revokes every trust and clears this browser cookie', async () => {
    const { req, res } = makeReqRes({ id: 'user-1' });

    await disableHandler(req as any, res as any);

    expect(mockRevokeAllForUser).toHaveBeenCalledWith('user-1');
    expect(mockClearCookie).toHaveBeenCalledWith(res, 'user-1');
    expect(revokedEvents()).toHaveLength(1);
    expect(revokedEvents()[0][1]).toMatchObject({ userId: 'user-1', metadata: { revoked: 2, scope: 'all' } });
  });

  it('skips the audit entry when there was nothing to revoke', async () => {
    mockRevokeAllForUser.mockResolvedValue(0);
    const { req, res } = makeReqRes({ id: 'user-1' });

    await disableHandler(req as any, res as any);

    expect(revokedEvents()).toHaveLength(0);
  });

  it('removes every passkey, since they are an alternative to the second factor being turned off', async () => {
    const { req, res } = makeReqRes({ id: 'user-1' });

    await disableHandler(req as any, res as any);

    expect(mockRemovePasskeys).toHaveBeenCalledWith('user-1');
    expect(passkeyRemovedEvents()[0][1]).toMatchObject({ metadata: { removed: 1, reason: 'mfa_disabled' } });
  });

  it('removes passkeys before turning MFA off, so a failure cannot orphan them', async () => {
    const order: string[] = [];
    mockRemovePasskeys.mockImplementation(async () => (order.push('passkeys'), 1));
    mockDisableMFA.mockImplementation(async () => (order.push('disable'), { success: true }));
    const { req, res } = makeReqRes({ id: 'user-1' });

    await disableHandler(req as any, res as any);

    expect(order).toEqual(['passkeys', 'disable']);
  });

  it('keeps passkeys when the enforcement policy refuses the disable', async () => {
    mockCanDisable.mockReturnValue(false);
    mockDisableMFA.mockRejectedValue(new Error('MFA cannot be disabled due to enforcement policy.'));
    const { req, res } = makeReqRes({ id: 'user-1' });

    await disableHandler(req as any, res as any);

    expect(res._getStatusCode()).toBe(400);
    expect(mockRemovePasskeys).not.toHaveBeenCalled();
  });
});

describe('/api/auth/mfa/force-reset', () => {
  beforeEach(() => {
    mockForceResetMFA.mockResolvedValue({ success: true, user: { id: 'target-1' } });
  });

  it("revokes the target user's trusts so a stolen cookie cannot outlive the reset", async () => {
    const { req, res } = makeReqRes(
      { id: 'admin-1', isAdmin: true },
      { userId: 'target-1', reason: 'Lost authenticator' }
    );

    await forceResetHandler(req as any, res as any);

    expect(mockRevokeAllForUser).toHaveBeenCalledWith('target-1');
    expect(revokedEvents()[0][1]).toMatchObject({
      userId: 'target-1',
      actorUserId: 'admin-1',
      metadata: { reason: 'mfa_force_reset' },
    });
    // The admin is not the target: clearing the responding browser's cookie would be wrong.
    expect(mockClearCookie).not.toHaveBeenCalled();
  });

  it('revokes nothing for a non-admin caller', async () => {
    const { req, res } = makeReqRes(
      { id: 'user-9', isAdmin: false },
      { userId: 'target-1', reason: 'Lost authenticator' }
    );

    await expect(forceResetHandler(req as any, res as any)).rejects.toThrow('Missing permission: users:moderate');
    expect(mockRevokeAllForUser).not.toHaveBeenCalled();
    expect(mockRemovePasskeys).not.toHaveBeenCalled();
  });

  it("removes the target user's passkeys so none can satisfy MFA after the reset", async () => {
    const { req, res } = makeReqRes(
      { id: 'admin-1', isAdmin: true },
      { userId: 'target-1', reason: 'Lost authenticator' }
    );

    await forceResetHandler(req as any, res as any);

    expect(mockRemovePasskeys).toHaveBeenCalledWith('target-1');
    expect(passkeyRemovedEvents()[0][1]).toMatchObject({
      userId: 'target-1',
      actorUserId: 'admin-1',
      metadata: { reason: 'mfa_force_reset' },
    });
  });
});
