import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';

const { mockAuthenticate } = vi.hoisted(() => ({ mockAuthenticate: vi.fn() }));

// optionalAuth pulls passport from the raw module and the apiKey shim from apiKeyAuth. The apiKey
// shim passes straight through when no X-API-Key is present, so the Bearer-JWT branch runs.
vi.mock('passport', () => ({ default: { authenticate: mockAuthenticate } }));
// `reject` stands in for the shim's own refusal (an invalid key, or a key missing the scopes).
const keyShim = vi.hoisted(() => ({ calls: [] as unknown[][], reject: undefined as Error | undefined }));
vi.mock('@server/middlewares/apiKeyAuth', () => ({
  apiKeyAuth:
    (...args: unknown[]) =>
    (_req: Request, _res: Response, next: NextFunction) => {
      keyShim.calls.push(args);
      next(keyShim.reject);
    },
}));

// The real admission (middlewares/oauthRouteGate.ts) runs; only its leaf reads are stubbed. `enforced`
// is the admin's enforceMFA toggle.
const enforcement = vi.hoisted(() => ({ enforced: false, readFails: false }));
vi.mock('@bike4mind/database', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/server-utils/auth/organizationMfa', () => ({
  requiresOrganizationMfaEnrollment: async () => false,
}));
vi.mock('@bike4mind/services', () => ({
  mfaService: {
    isMfaEnforcementExempt: (u: { isPersona?: boolean }) => u.isPersona === true,
    userHasMFAConfigured: (u: { mfa?: { totpEnabled?: boolean } }) => !!u.mfa?.totpEnabled,
  },
}));
vi.mock('@bike4mind/auth/mfaService/utils', async () => (await import('@bike4mind/services')).mfaService);
vi.mock('@bike4mind/utils', () => ({
  getSettingsMap: async () => {
    if (enforcement.readFails) throw new Error('settings read failed');
    return {};
  },
  getSettingsValue: (name: string) => name === 'enforceMFA' && enforcement.enforced,
}));
vi.mock('@bike4mind/utils/settings', () => import('@bike4mind/utils'));

import { ApiKeyScope } from '@bike4mind/common';
import { createOptionalAuth, optionalAuth } from './optionalAuth';

const make = (headers: Record<string, string> = {}) => {
  const req = { headers } as unknown as Request;
  const res = { headersSent: false } as Response;
  const next = vi.fn() as unknown as NextFunction;
  return { req, res, next };
};

/** Queue the (err, user) the mocked passport.authenticate callback will receive. */
const queueAuthResult = (err: unknown, user: unknown) => {
  mockAuthenticate.mockImplementation((_s: string, _o: unknown, cb: (e: unknown, u: unknown) => void) => {
    return (_req: Request, _res: Response, _next: NextFunction) => cb(err, user);
  });
};

beforeEach(() => {
  mockAuthenticate.mockReset();
  keyShim.calls.length = 0;
  keyShim.reject = undefined;
  enforcement.enforced = false;
  enforcement.readFails = false;
});

describe('optionalAuth', () => {
  it('sets req.user from a valid first-party Bearer token', async () => {
    queueAuthResult(null, { id: 'u1' });
    const { req, res, next } = make({ authorization: 'Bearer good.token' });
    await optionalAuth(req, res, next);
    expect(req.user).toEqual({ id: 'u1' });
    expect(next).toHaveBeenCalledOnce();
  });

  // The bypass this route family had: an openid-only OAuth token was admitted as a full user, so a
  // relying-party app could mint a gate-proof cookie / write annotations as the subject user. It
  // must degrade to anonymous, exactly as oauthRouteGate default-denies it on the normal chain.
  it('degrades a relying-party OAuth access token to anonymous - does NOT set req.user', async () => {
    queueAuthResult(null, { id: 'u1', oauthGrant: { scopes: ['openid'], clientId: 'c1' } });
    const { req, res, next } = make({ authorization: 'Bearer oauth.token' });
    await optionalAuth(req, res, next);
    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('degrades a pre-MFA (mfaPending) session to anonymous', async () => {
    queueAuthResult(null, { id: 'u1', mfaPending: true });
    const { req, res, next } = make({ authorization: 'Bearer pending.token' });
    await optionalAuth(req, res, next);
    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('stays anonymous with no Authorization header (never runs the JWT strategy)', async () => {
    const { req, res, next } = make({});
    await optionalAuth(req, res, next);
    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
    expect(mockAuthenticate).not.toHaveBeenCalled();
  });

  it('degrades a session that owes MFA enrollment to anonymous', async () => {
    enforcement.enforced = true;
    queueAuthResult(null, { id: 'u1' });
    const { req, res, next } = make({ authorization: 'Bearer owing.token' });
    await optionalAuth(req, res, next);
    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('admits an enrolled session under enforcement', async () => {
    enforcement.enforced = true;
    const user = { id: 'u1', mfa: { totpEnabled: true } };
    queueAuthResult(null, user);
    const { req, res, next } = make({ authorization: 'Bearer good.token' });
    await optionalAuth(req, res, next);
    expect(req.user).toEqual(user);
    expect(next).toHaveBeenCalledOnce();
  });

  it.each([false, true])('degrades impersonation to anonymous with enforceMFA=%s', async enforced => {
    enforcement.enforced = enforced;
    queueAuthResult(null, { id: 'u1', impersonatedBy: 'admin-1', mfa: { totpEnabled: true } });
    const { req, res, next } = make({ authorization: 'Bearer support.token' });
    await optionalAuth(req, res, next);
    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  it('degrades to anonymous when the enforcement read fails', async () => {
    enforcement.readFails = true;
    queueAuthResult(null, { id: 'u1' });
    const { req, res, next } = make({ authorization: 'Bearer good.token' });
    await optionalAuth(req, res, next);
    expect(req.user).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });
});

describe('createOptionalAuth', () => {
  const PUBLISH_SCOPES = [ApiKeyScope.ARTIFACTS_PUBLISH, ApiKeyScope.ADMIN];

  it('runs the key shim with its scopes and grandfathering', async () => {
    const { req, res, next } = make({ 'x-api-key': 'b4m_key' });
    await createOptionalAuth(PUBLISH_SCOPES, { grandfatherLegacyKeys: true })(req, res, next);
    expect(keyShim.calls).toEqual([[PUBLISH_SCOPES, undefined, { grandfatherLegacyKeys: true }]]);
    expect(next).toHaveBeenCalledOnce();
  });

  it('keeps optionalAuth unscoped', async () => {
    const { req, res, next } = make({});
    await optionalAuth(req, res, next);
    expect(keyShim.calls).toEqual([[undefined, undefined, { grandfatherLegacyKeys: false }]]);
  });

  it('stops a key the shim refuses instead of degrading it to anonymous', async () => {
    keyShim.reject = Object.assign(new Error('Insufficient API key permissions'), { statusCode: 403 });
    const { req, res, next } = make({ 'x-api-key': 'b4m_key', authorization: 'Bearer good.token' });
    await expect(createOptionalAuth(PUBLISH_SCOPES)(req, res, next)).rejects.toMatchObject({ statusCode: 403 });
    expect(next).not.toHaveBeenCalled();
    expect(mockAuthenticate).not.toHaveBeenCalled();
  });

  it('refuses an MCP connector token instead of degrading it to anonymous, since it is accepted only at /mcp', async () => {
    const { req, res, next } = make({ authorization: 'Bearer b4mc_65f000000000000000000001.secret' });
    await expect(createOptionalAuth(PUBLISH_SCOPES)(req, res, next)).rejects.toMatchObject({ statusCode: 401 });
    expect(next).not.toHaveBeenCalled();
    expect(keyShim.calls).toEqual([]);
    expect(mockAuthenticate).not.toHaveBeenCalled();
  });
});
