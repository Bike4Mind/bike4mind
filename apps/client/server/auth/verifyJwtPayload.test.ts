import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * verifyJwtPayload is the passport-jwt verify callback backing every authenticated
 * request. It must reject a stale tokenVersion (the revocation kill switch) and, when the
 * token carries impersonatedBy, propagate it onto req.user so logout.ts's impersonation
 * guard can see it - see auth.ts:73 and the reopened impersonation-refresh review finding.
 */

const mockFindById = vi.hoisted(() => vi.fn());
const mockFindSession = vi.hoisted(() => vi.fn());
const mockAssertAccountStateUsable = vi.hoisted(() => vi.fn());
const mockIsImpersonatorAuthorized = vi.hoisted(() => vi.fn());

vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  User: { findById: mockFindById },
}));
vi.mock('@bike4mind/database/models/auth/AuthSessionModel', () => ({
  authSessionRepository: { findBySid: mockFindSession },
}));
vi.mock('@bike4mind/server-utils/auth/assertAccountStateUsable', () => ({
  assertAccountStateUsable: mockAssertAccountStateUsable,
}));

vi.mock('@bike4mind/server-utils/auth/impersonatorAccess', () => ({
  isImpersonatorAuthorized: mockIsImpersonatorAuthorized,
}));

import { verifyJwtPayload } from './verifyJwtPayload';

describe('verifyJwtPayload', () => {
  beforeEach(() => {
    mockFindById.mockReset();
    mockFindSession.mockReset().mockResolvedValue({
      userId: 'customer-1',
      impersonatedBy: 'admin-9',
      expiresAt: new Date(Date.now() + 60_000),
      impersonationExpiresAt: new Date(Date.now() + 60_000),
    });
    mockAssertAccountStateUsable.mockReset();
    mockIsImpersonatorAuthorized.mockReset().mockResolvedValue(true);
  });

  describe('session liveness', () => {
    const liveSession = () => ({ userId: 'user-1', impersonatedBy: null, expiresAt: new Date(Date.now() + 60_000) });

    it('rejects the next request once the session behind the token is revoked', async () => {
      mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
      const session: { userId: string; impersonatedBy: null; expiresAt: Date; revokedAt?: Date } = liveSession();
      mockFindSession.mockImplementation(async () => ({ ...session }));
      const token = { id: 'user-1', sid: 'sid-1', tokenVersion: 0 };

      const before = vi.fn();
      await verifyJwtPayload(token, before);
      expect(before).toHaveBeenCalledWith(null, expect.objectContaining({ id: 'user-1', sid: 'sid-1' }));

      session.revokedAt = new Date();
      const after = vi.fn();
      await verifyJwtPayload(token, after);
      expect(after).toHaveBeenCalledWith(null, false);
      expect(mockFindSession).toHaveBeenCalledWith('sid-1');
    });

    it.each([
      ['missing', null],
      ['expired', { userId: 'user-1', expiresAt: new Date(0) }],
      ['owned by another user', { userId: 'user-2', expiresAt: new Date(Date.now() + 60_000) }],
    ])('rejects a token whose session is %s', async (_label, session) => {
      mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
      mockFindSession.mockResolvedValue(session);
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', sid: 'sid-1', tokenVersion: 0 }, done);

      expect(done).toHaveBeenCalledWith(null, false);
    });

    it('treats a session lookup error as an auth failure', async () => {
      mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
      mockFindSession.mockRejectedValue(new Error('ECONNRESET'));
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', sid: 'sid-1', tokenVersion: 0 }, done);

      expect(done).toHaveBeenCalledWith(null, false);
    });
  });

  describe('impersonating admin', () => {
    const token = { id: 'customer-1', sid: 'support-sid', tokenVersion: 0, impersonatedBy: 'admin-9' };

    it('rejects the next request once the admin loses impersonation access', async () => {
      mockFindById.mockResolvedValue({ id: 'customer-1', tokenVersion: 0, isSystem: false });

      const before = vi.fn();
      await verifyJwtPayload(token, before);
      expect(before).toHaveBeenCalledWith(null, expect.objectContaining({ impersonatedBy: 'admin-9' }));

      mockIsImpersonatorAuthorized.mockResolvedValue(false);
      const after = vi.fn();
      await verifyJwtPayload(token, after);
      expect(after).toHaveBeenCalledWith(null, false);
      expect(mockIsImpersonatorAuthorized).toHaveBeenLastCalledWith('admin-9');
    });

    it('rejects the next request once the support session is revoked', async () => {
      mockFindById.mockResolvedValue({ id: 'customer-1', tokenVersion: 0, isSystem: false });
      const session: Record<string, unknown> = {
        userId: 'customer-1',
        impersonatedBy: 'admin-9',
        expiresAt: new Date(Date.now() + 60_000),
        impersonationExpiresAt: new Date(Date.now() + 60_000),
      };
      mockFindSession.mockImplementation(async () => ({ ...session }));

      const before = vi.fn();
      await verifyJwtPayload(token, before);
      expect(before).toHaveBeenCalledWith(null, expect.objectContaining({ impersonatedBy: 'admin-9' }));

      session.revokedAt = new Date();
      const after = vi.fn();
      await verifyJwtPayload(token, after);
      expect(after).toHaveBeenCalledWith(null, false);
    });

    it('rejects an impersonated token that carries no sid without consulting the admin', async () => {
      mockFindById.mockResolvedValue({ id: 'customer-1', tokenVersion: 0, isSystem: false });
      const done = vi.fn();

      await verifyJwtPayload({ id: 'customer-1', tokenVersion: 0, impersonatedBy: 'admin-9' }, done);

      expect(done).toHaveBeenCalledWith(null, false);
      expect(mockIsImpersonatorAuthorized).not.toHaveBeenCalled();
    });

    it('does not consult the admin check for an ordinary session', async () => {
      mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
      mockFindSession.mockResolvedValue({ userId: 'user-1', expiresAt: new Date(Date.now() + 60_000) });
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', sid: 'sid-1', tokenVersion: 0 }, done);

      expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ id: 'user-1' }));
      expect(mockIsImpersonatorAuthorized).not.toHaveBeenCalled();
    });
  });

  it('propagates impersonatedBy onto the authenticated user', async () => {
    mockFindById.mockResolvedValue({ id: 'customer-1', tokenVersion: 0, isSystem: false });
    const done = vi.fn();

    await verifyJwtPayload({ id: 'customer-1', sid: 'support-sid', tokenVersion: 0, impersonatedBy: 'admin-9' }, done);

    expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ impersonatedBy: 'admin-9' }));
  });

  it('leaves impersonatedBy undefined for a non-impersonated token', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
    const done = vi.fn();

    await verifyJwtPayload({ id: 'user-1', tokenVersion: 0 }, done);

    const [, user] = done.mock.calls[0];
    expect((user as { impersonatedBy?: string }).impersonatedBy).toBeUndefined();
    expect(mockFindSession).not.toHaveBeenCalled();
  });

  it.each([
    { impersonationExpiresAt: new Date(0) },
    { revokedAt: new Date() },
    { impersonatedBy: 'different-admin' },
    { userId: 'different-user' },
  ])('rejects an expired, revoked or mismatched support session: %o', async override => {
    mockFindById.mockResolvedValue({ id: 'customer-1', tokenVersion: 0 });
    mockFindSession.mockResolvedValue({
      userId: 'customer-1',
      impersonatedBy: 'admin-9',
      expiresAt: new Date(Date.now() + 60_000),
      impersonationExpiresAt: new Date(Date.now() + 60_000),
      ...override,
    });
    const done = vi.fn();
    await verifyJwtPayload({ id: 'customer-1', sid: 'sid', impersonatedBy: 'admin-9' }, done);
    expect(done).toHaveBeenCalledWith(null, false);
  });

  it('exposes the token exp (seconds) as accessTokenExpiresAt in milliseconds', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
    const done = vi.fn();
    const exp = 1_900_000_000;

    await verifyJwtPayload({ id: 'user-1', tokenVersion: 0, exp }, done);

    const [, user] = done.mock.calls[0];
    expect((user as { accessTokenExpiresAt?: Date }).accessTokenExpiresAt).toEqual(new Date(exp * 1000));
  });

  it('leaves accessTokenExpiresAt undefined for a token without exp (ticket.ts applies the TTL fallback)', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
    const done = vi.fn();

    await verifyJwtPayload({ id: 'user-1', tokenVersion: 0 }, done);

    const [, user] = done.mock.calls[0];
    expect((user as { accessTokenExpiresAt?: Date }).accessTokenExpiresAt).toBeUndefined();
  });

  it('rejects a token minted for a different path (e.g. a refresh token replayed here)', async () => {
    const done = vi.fn();

    await verifyJwtPayload({ id: 'user-1', tokenVersion: 0, typ: 'refresh' }, done);

    expect(done).toHaveBeenCalledWith(null, false);
    expect(mockFindById).not.toHaveBeenCalled();
  });

  it('accepts a legacy pre-claim token with no typ', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
    const done = vi.fn();

    await verifyJwtPayload({ id: 'user-1', tokenVersion: 0 }, done);

    expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ id: 'user-1' }));
  });

  it('rejects a stale tokenVersion (the revocation kill switch)', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 2, isSystem: false });
    const done = vi.fn();

    await verifyJwtPayload({ id: 'user-1', tokenVersion: 1 }, done);

    expect(done).toHaveBeenCalledWith(null, false);
  });

  it('rejects a system user', async () => {
    mockFindById.mockResolvedValue({ id: 'system-1', tokenVersion: 0, isSystem: true });
    const done = vi.fn();

    await verifyJwtPayload({ id: 'system-1', tokenVersion: 0 }, done);

    expect(done).toHaveBeenCalledWith(null, false);
  });

  it('rejects a blocked account', async () => {
    const user = { id: 'user-1', tokenVersion: 0, isSystem: false };
    mockFindById.mockResolvedValue(user);
    mockAssertAccountStateUsable.mockImplementation(() => {
      throw new Error('blocked');
    });
    const done = vi.fn();

    await verifyJwtPayload({ id: 'user-1', tokenVersion: 0 }, done);

    expect(mockAssertAccountStateUsable).toHaveBeenCalledWith(user);
    expect(done).toHaveBeenCalledWith(null, false);
  });

  it('rejects when the user no longer exists', async () => {
    mockFindById.mockResolvedValue(null);
    const done = vi.fn();

    await verifyJwtPayload({ id: 'ghost-1', tokenVersion: 0 }, done);

    expect(done).toHaveBeenCalledWith(null, false);
  });

  it('treats a DB error as an auth failure instead of throwing', async () => {
    mockFindById.mockRejectedValue(new Error('ECONNRESET'));
    const done = vi.fn();

    await verifyJwtPayload({ id: 'user-1', tokenVersion: 0 }, done);

    expect(done).toHaveBeenCalledWith(null, false);
  });

  it('stamps oauthGrant onto the user for a kind:oauth token (the marker oauthRouteGate keys default-deny on)', async () => {
    // Wiring guard: dropping this stamping makes the route gate a no-op (grant undefined -> next()),
    // silently opening every JWT-authed route to a relying-party OAuth token. The gate can only
    // default-deny what verifyJwtPayload marks.
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
    const done = vi.fn();

    await verifyJwtPayload(
      { id: 'user-1', tokenVersion: 0, kind: 'oauth', client_id: 'rp-1', scope: 'openid profile', aud: 'https://api' },
      done
    );

    const [, user] = done.mock.calls[0];
    expect((user as { oauthGrant?: unknown }).oauthGrant).toEqual({
      clientId: 'rp-1',
      scopes: ['openid', 'profile'],
      aud: 'https://api',
    });
  });

  it('leaves oauthGrant unset for a first-party session (no kind), so the gate is a no-op for it', async () => {
    mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
    const done = vi.fn();

    await verifyJwtPayload({ id: 'user-1', tokenVersion: 0 }, done);

    const [, user] = done.mock.calls[0];
    expect((user as { oauthGrant?: unknown }).oauthGrant).toBeUndefined();
  });

  describe('session client', () => {
    const liveSession = (clientId?: string | null) => ({
      userId: 'user-1',
      impersonatedBy: null,
      expiresAt: new Date(Date.now() + 60_000),
      ...(clientId === undefined ? {} : { clientId }),
    });
    const clientIdOf = (done: ReturnType<typeof vi.fn>) => (done.mock.calls[0][1] as { clientId?: unknown }).clientId;

    beforeEach(() => {
      mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
    });

    it('surfaces the OAuth client the session was issued to', async () => {
      mockFindSession.mockResolvedValue(liveSession('b4m-desktop'));
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', sid: 'sid-1', tokenVersion: 0 }, done);

      expect(clientIdOf(done)).toBe('b4m-desktop');
    });

    it.each([
      ['a null client', null],
      ['no client field (a session issued before the field existed)', undefined],
    ])('sets null for a session with %s', async (_label, clientId) => {
      mockFindSession.mockResolvedValue(liveSession(clientId));
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', sid: 'sid-1', tokenVersion: 0 }, done);

      expect(clientIdOf(done)).toBeNull();
    });

    it('sets null for a token without a sid, without reading any session', async () => {
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', tokenVersion: 0 }, done);

      expect(clientIdOf(done)).toBeNull();
      expect(mockFindSession).not.toHaveBeenCalled();
    });

    it('takes the client from the session row, never from a client claim in the token', async () => {
      mockFindSession.mockResolvedValue(liveSession('b4m-desktop'));
      const done = vi.fn();

      await verifyJwtPayload(
        { id: 'user-1', sid: 'sid-1', tokenVersion: 0, kind: 'oauth', client_id: 'b4m-host', scope: 'openid' },
        done
      );

      expect(clientIdOf(done)).toBe('b4m-desktop');
    });

    it('surfaces the session client on an impersonated session', async () => {
      mockFindById.mockResolvedValue({ id: 'customer-1', tokenVersion: 0, isSystem: false });
      mockFindSession.mockResolvedValue({
        userId: 'customer-1',
        impersonatedBy: 'admin-9',
        expiresAt: new Date(Date.now() + 60_000),
        impersonationExpiresAt: new Date(Date.now() + 60_000),
        clientId: 'b4m-desktop',
      });
      const done = vi.fn();

      await verifyJwtPayload(
        { id: 'customer-1', sid: 'support-sid', tokenVersion: 0, impersonatedBy: 'admin-9' },
        done
      );

      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ impersonatedBy: 'admin-9', clientId: 'b4m-desktop' })
      );
    });

    it('takes no client from a token claim when there is no session', async () => {
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', tokenVersion: 0, kind: 'oauth', client_id: 'b4m-host' }, done);

      expect(clientIdOf(done)).toBeNull();
    });
  });

  describe('pending sign-in origin', () => {
    const origin = { signInStrategy: 'google', signInVia: 'oauth' };

    it('surfaces the origin claims as mfaSignIn on a pending token', async () => {
      mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', tokenVersion: 0, mfaPending: true, ...origin }, done);

      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ mfaPending: true, mfaSignIn: { strategy: 'google', createdVia: 'oauth' } })
      );
    });

    it('ignores origin claims on a token that is not pending', async () => {
      mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', tokenVersion: 0, ...origin }, done);

      const [, user] = done.mock.calls[0];
      expect((user as { mfaSignIn?: unknown }).mfaSignIn).toBeUndefined();
    });

    it.each([
      ['only the strategy', { signInStrategy: 'google' }],
      ['only the created-via', { signInVia: 'oauth' }],
    ])('sets no origin on a pending token carrying %s', async (_label, partial) => {
      mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', tokenVersion: 0, mfaPending: true, ...partial }, done);

      const [, user] = done.mock.calls[0];
      expect((user as { mfaSignIn?: unknown }).mfaSignIn).toBeUndefined();
    });

    it('sets no origin on a pending token that lacks one (a pre-upgrade token)', async () => {
      mockFindById.mockResolvedValue({ id: 'user-1', tokenVersion: 0, isSystem: false });
      const done = vi.fn();

      await verifyJwtPayload({ id: 'user-1', tokenVersion: 0, mfaPending: true }, done);

      const [, user] = done.mock.calls[0];
      expect((user as { mfaSignIn?: unknown }).mfaSignIn).toBeUndefined();
    });
  });
});
