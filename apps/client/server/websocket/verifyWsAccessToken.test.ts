import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockFindByKeyName = vi.fn();
vi.mock('@bike4mind/database/infra', () => ({
  secretRotationRepository: { findByKeyNameWithSecret: (...args: unknown[]) => mockFindByKeyName(...args) },
}));

const mockIsWithinGraceWindow = vi.fn();
vi.mock('@bike4mind/server-utils/auth/secretRotationGrace', () => ({
  isRotatedSecretWithinGraceWindow: (...args: unknown[]) => mockIsWithinGraceWindow(...args),
}));

const mockVerifyToken = vi.fn();
vi.mock('@server/auth/tokenGenerator', () => ({
  authTokenGenerator: { verifyToken: (...args: unknown[]) => mockVerifyToken(...args) },
}));

vi.mock('@bike4mind/services', () => ({
  isTokenTypeAcceptable: (tokenType: unknown, expected: string) => tokenType === undefined || tokenType === expected,
  isTokenVersionCurrent: (payloadVersion?: number, userVersion?: number) =>
    (payloadVersion ?? 0) === (userVersion ?? 0),
}));

const mockFindById = vi.fn();
const mockAssertAccountStateUsable = vi.fn();
const mockFindRoles = vi.fn();
const liveSession = (over: Record<string, unknown> = {}) => ({
  sid: 's1',
  userId: 'user-1',
  revokedAt: null,
  expiresAt: new Date(Date.now() + 60_000),
  ...over,
});
const mockFindBySid = vi.fn(async (_sid: unknown): Promise<unknown> => liveSession());
vi.mock('@bike4mind/database', () => ({
  User: { findById: (...args: unknown[]) => mockFindById(...args) },
  authSessionRepository: { findBySid: (sid: unknown) => mockFindBySid(sid) },
  adminRoleRepository: { findByIds: (...args: unknown[]) => mockFindRoles(...args) },
}));
vi.mock('@bike4mind/database/models/infra/admin/AdminRoleModel', () => ({
  adminRoleRepository: { findByIds: (...args: unknown[]) => mockFindRoles(...args) },
}));
vi.mock('@bike4mind/server-utils/auth/assertAccountStateUsable', () => ({
  assertAccountStateUsable: (...args: unknown[]) => mockAssertAccountStateUsable(...args),
}));

vi.mock('@bike4mind/server-utils/utils/errors', () => ({
  NotFoundError: class NotFoundError extends Error {},
  UnauthorizedError: class UnauthorizedError extends Error {},
  ForbiddenError: class ForbiddenError extends Error {},
}));

const mockIsMfaEnrollmentOwed = vi.fn(async (_user: unknown, _opts?: unknown) => false);
vi.mock('@bike4mind/server-utils/auth/mfaEnforcement', () => ({
  isMfaEnrollmentOwed: (user: unknown, opts?: unknown) => mockIsMfaEnrollmentOwed(user, opts),
  MFA_ENROLLMENT_REQUIRED_MESSAGE: 'MFA enrollment required.',
}));

import { verifyWsAccessToken, verifyWsAccessTokenClaims, verifyWsSubscriberToken } from './verifyWsAccessToken';
import { configureSecretsAtRest, encryptAtRest, generateEncryptionKey } from '@bike4mind/utils/security';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { ACCOUNT_DELETION_PENDING_CODE, hasAdminPermission } from '@bike4mind/common';

const PENDING_DELETION = {
  requestedAt: new Date('2026-11-01T00:00:00Z'),
  scheduledFor: new Date('2026-12-01T00:00:00Z'),
  source: 'self_serve',
};

describe('verifyWsAccessToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 3, typ: 'access' });
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 3 });
    mockAssertAccountStateUsable.mockReturnValue(undefined);
  });

  it('returns the user for a current access token', async () => {
    await expect(verifyWsAccessToken('token-123')).resolves.toEqual({ id: 'user-1', tokenVersion: 3 });
  });

  it('rejects a token whose tokenVersion is stale relative to the user', async () => {
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 2, typ: 'access' });

    await expect(verifyWsAccessToken('token-123')).rejects.toThrow('Session expired');
  });

  it('rejects a refresh token presented as an access token', async () => {
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 3, typ: 'refresh' });

    await expect(verifyWsAccessToken('token-123')).rejects.toThrow('Invalid token type');
    expect(mockFindById).not.toHaveBeenCalled();
  });

  it('rejects a relying-party OAuth access token (kind=oauth) before touching the user', async () => {
    // An OAuth access token is scope/audience-bound to OAuth-reachable REST routes, not a session
    // credential for the socket. oauthRouteGate does not cover this surface, so the default-deny
    // must live here or the token would ride the socket as a full session.
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 3, typ: 'access', kind: 'oauth' });

    await expect(verifyWsAccessToken('token-123')).rejects.toThrow('OAuth access tokens are not accepted');
    expect(mockFindById).not.toHaveBeenCalled();
  });

  it('rejects an mfaPending token before touching the user', async () => {
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 3, typ: 'access', mfaPending: true });

    await expect(verifyWsAccessToken('token-123')).rejects.toThrow('MFA verification required');
    expect(mockFindById).not.toHaveBeenCalled();
  });

  it('rejects a blocked account', async () => {
    mockAssertAccountStateUsable.mockImplementation(() => {
      throw new Error('blocked');
    });

    await expect(verifyWsAccessToken('token-123')).rejects.toThrow('blocked');
  });

  it('rejects a deletion-pending account with the deletion-pending code', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 3, deletion: PENDING_DELETION });

    await expect(verifyWsAccessToken('token-123')).rejects.toMatchObject({
      additionalInfo: { code: ACCOUNT_DELETION_PENDING_CODE },
    });
  });

  it('accepts a legacy token carrying no typ and no tokenVersion against a default-version user', async () => {
    mockVerifyToken.mockReturnValue({ id: 'user-1' });
    mockFindById.mockResolvedValue({ id: 'user-1' });

    await expect(verifyWsAccessToken('token-123')).resolves.toEqual({ id: 'user-1' });
  });

  it('fires the kill switch on a legacy token once the user version is bumped', async () => {
    mockVerifyToken.mockReturnValue({ id: 'user-1' });
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 1 });

    await expect(verifyWsAccessToken('token-123')).rejects.toThrow('Session expired');
  });

  it('throws when the decoded user no longer exists', async () => {
    mockFindById.mockResolvedValue(null);

    await expect(verifyWsAccessToken('token-123')).rejects.toThrow('User not found');
  });

  it('passes the rotated previousKey only within the grace window', async () => {
    mockFindByKeyName.mockResolvedValue({ rotatedAt: new Date(), previousKey: 'prev-secret' });
    mockIsWithinGraceWindow.mockReturnValue(true);

    await verifyWsAccessToken('token-123');

    expect(mockVerifyToken).toHaveBeenCalledWith('token-123', 'prev-secret');
  });

  // Regression guard: previousKey is stored encrypted at rest, so a reader that skips
  // decryptAtRest verifies grace-window tokens against ciphertext and every real rotated
  // token fails. The plaintext fixture above cannot catch that (decrypt passes plaintext
  // through unchanged); this one holds real ciphertext and fails if the decrypt is dropped.
  it('decrypts an encrypted rotated previousKey before verifying', async () => {
    const PREV_SECRET = 'the-outgoing-signing-secret';
    configureSecretsAtRest(generateEncryptionKey());
    try {
      const ciphertext = encryptAtRest(PREV_SECRET);
      expect(ciphertext).not.toBe(PREV_SECRET); // guard the fixture itself is encrypted
      mockFindByKeyName.mockResolvedValue({ rotatedAt: new Date(), previousKey: ciphertext });
      mockIsWithinGraceWindow.mockReturnValue(true);

      await verifyWsAccessToken('token-123');

      expect(mockVerifyToken).toHaveBeenCalledWith('token-123', PREV_SECRET);
    } finally {
      configureSecretsAtRest(undefined);
    }
  });
});

describe('verifyWsAccessToken: enforceMFA for an existing session', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsMfaEnrollmentOwed.mockReset().mockResolvedValue(false);
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 0, typ: 'access' });
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0 });
  });

  it('refuses a valid session token once the user owes MFA enrollment', async () => {
    mockIsMfaEnrollmentOwed.mockResolvedValueOnce(true);
    // Forbidden, not Unauthorized: the token is valid, so a client must re-enroll rather than
    // refresh, exactly as REST answers 403 rather than 401 on this gate.
    const refusal = await verifyWsAccessToken('token').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ForbiddenError);
    expect((refusal as Error).message).toBe('MFA enrollment required.');
  });

  it('accepts the same token while no enrollment is owed', async () => {
    await expect(verifyWsAccessToken('token')).resolves.toMatchObject({ id: 'user-1' });
    expect(mockIsMfaEnrollmentOwed).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }), {
      impersonatedBy: undefined,
    });
  });

  it('refuses impersonation on the alternate realtime credential path', async () => {
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 0, typ: 'access', impersonatedBy: 'admin-1' });
    await expect(verifyWsAccessToken('token')).rejects.toThrow('Impersonated sessions cannot use realtime credentials');
    expect(mockIsMfaEnrollmentOwed).not.toHaveBeenCalled();
  });

  it('fails closed when the enforcement read fails', async () => {
    mockIsMfaEnrollmentOwed.mockRejectedValueOnce(new Error('settings read failed'));
    await expect(verifyWsAccessToken('token')).rejects.toThrow('settings read failed');
  });
});

describe('verifyWsAccessToken session liveness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 3, typ: 'access', sid: 's1' });
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 3 });
    mockFindBySid.mockImplementation(async () => liveSession());
  });

  it.each([
    ['revoked', liveSession({ revokedAt: new Date() })],
    ['expired', liveSession({ expiresAt: new Date(Date.now() - 1000) })],
    ['owned by another user', liveSession({ userId: 'user-2' })],
    ['missing', null],
  ])('rejects a token whose session is %s', async (_label, session) => {
    mockFindBySid.mockImplementation(async () => session);
    await expect(verifyWsAccessToken('token-123')).rejects.toThrow('Session expired');
    expect(mockFindBySid).toHaveBeenCalledWith('s1');
  });

  it('accepts a token whose session is live', async () => {
    await expect(verifyWsAccessToken('token-123')).resolves.toMatchObject({ id: 'user-1' });
  });

  it('accepts a sid-less token without reading a session', async () => {
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 3, typ: 'access' });
    await expect(verifyWsAccessToken('token-123')).resolves.toMatchObject({ id: 'user-1' });
    expect(mockFindBySid).not.toHaveBeenCalled();
  });

  it('fails closed when the session lookup throws', async () => {
    mockFindBySid.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('db down'));
    await expect(verifyWsAccessToken('token-123')).rejects.toThrow('db down');
    await expect(verifyWsAccessTokenClaims('token-123')).rejects.toThrow('db down');
  });
});

describe('verifyWsAccessTokenClaims', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 3 });
    mockAssertAccountStateUsable.mockReturnValue(undefined);
  });

  it('returns the session id, tokenVersion and expiry (exp seconds converted to a Date in ms)', async () => {
    const exp = 1_900_000_000;
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 3, typ: 'access', sid: 's1', exp });

    await expect(verifyWsAccessTokenClaims('token-123')).resolves.toEqual({
      user: { id: 'user-1', tokenVersion: 3 },
      sid: 's1',
      tokenVersion: 3,
      expiresAt: new Date(exp * 1000),
    });
  });

  it('treats a non-string sid as absent', async () => {
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 3, typ: 'access', sid: 42, exp: 1_900_000_000 });

    expect((await verifyWsAccessTokenClaims('token-123')).sid).toBeUndefined();
  });

  it('normalizes a legacy token without version or exp to tokenVersion 0 and no expiry', async () => {
    mockVerifyToken.mockReturnValue({ id: 'user-1', typ: 'access' });
    mockFindById.mockResolvedValue({ id: 'user-1' });

    const claims = await verifyWsAccessTokenClaims('token-123');

    expect(claims.tokenVersion).toBe(0);
    expect(claims.expiresAt).toBeUndefined();
  });
});

describe('verifyWsSubscriberToken role-held admin permissions', () => {
  const ROLE_ID = 'a'.repeat(24);
  const DELETED_ROLE_ID = 'c'.repeat(24);

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'user-1', tokenVersion: 3, typ: 'access' });
    mockAssertAccountStateUsable.mockReturnValue(undefined);
    mockFindRoles.mockResolvedValue([{ permissions: ['settings:manage'] }]);
  });

  it('counts a permission held only through a role', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 3, adminRoleIds: [ROLE_ID] });

    const user = await verifyWsSubscriberToken('token-123');

    expect(mockFindRoles).toHaveBeenCalledWith([ROLE_ID]);
    expect(hasAdminPermission(user, 'settings:manage')).toBe(true);
  });

  it('refuses the permission on the next call once the role is removed', async () => {
    mockFindById.mockResolvedValueOnce({ id: 'user-1', tokenVersion: 3, adminRoleIds: [ROLE_ID] });
    expect(hasAdminPermission(await verifyWsSubscriberToken('token-123'), 'settings:manage')).toBe(true);

    mockFindById.mockResolvedValueOnce({ id: 'user-1', tokenVersion: 3, adminRoleIds: [] });
    expect(hasAdminPermission(await verifyWsSubscriberToken('token-123'), 'settings:manage')).toBe(false);
  });

  it('grants nothing for a deleted or malformed role id', async () => {
    mockFindRoles.mockResolvedValue([]);
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 3, adminRoleIds: [DELETED_ROLE_ID, 'not-an-id'] });

    const user = await verifyWsSubscriberToken('token-123');

    expect(mockFindRoles).toHaveBeenCalledWith([DELETED_ROLE_ID]);
    expect(hasAdminPermission(user, 'settings:manage')).toBe(false);
  });

  it('fails the request rather than widening access when the role lookup throws', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 3, adminRoleIds: [ROLE_ID] });
    mockFindRoles.mockRejectedValue(new Error('db down'));

    await expect(verifyWsSubscriberToken('token-123')).rejects.toThrow('db down');
  });

  it('does not look up roles for a refused credential', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 3, adminRoleIds: [ROLE_ID] });
    mockAssertAccountStateUsable.mockImplementation(() => {
      throw new Error('blocked');
    });

    await expect(verifyWsSubscriberToken('token-123')).rejects.toThrow('blocked');
    expect(mockFindRoles).not.toHaveBeenCalled();
  });

  it('leaves reauth and unsubscribe verification free of any role lookup', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 3, adminRoleIds: [ROLE_ID] });
    mockFindRoles.mockRejectedValue(new Error('db down'));

    await expect(verifyWsAccessToken('token-123')).resolves.toMatchObject({ id: 'user-1' });
    await expect(verifyWsAccessTokenClaims('token-123')).resolves.toMatchObject({ user: { id: 'user-1' } });
    expect(mockFindRoles).not.toHaveBeenCalled();
  });
});
