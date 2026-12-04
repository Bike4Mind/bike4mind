import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

const { mockFindBySid, mockMarkStepUp, mockCountPasskeys } = vi.hoisted(() => ({
  mockFindBySid: vi.fn(),
  mockMarkStepUp: vi.fn(),
  mockCountPasskeys: vi.fn(),
}));

vi.mock('@bike4mind/auth/mfaService/utils', async importOriginal => {
  const root = await import('@bike4mind/services');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    userHasMFAConfigured: root.mfaService.userHasMFAConfigured,
    userHasTotpConfigured: root.mfaService.userHasTotpConfigured,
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
  authSessionRepository: { findBySid: mockFindBySid, markStepUp: mockMarkStepUp },
  passkeyCredentialRepository: { countByUser: mockCountPasskeys },
}));
vi.mock('@bike4mind/services', () => ({
  mfaService: {
    userHasMFAConfigured: (user: { mfa?: { totpEnabled?: boolean; passkeyEnabled?: boolean } }) =>
      !!user.mfa?.totpEnabled || !!user.mfa?.passkeyEnabled,
    userHasTotpConfigured: (user: { mfa?: { totpEnabled?: boolean } }) => !!user.mfa?.totpEnabled,
  },
}));

import {
  FRESH_SIGN_IN_WINDOW_MS,
  STEP_UP_WINDOW_MS,
  getStepUpUntil,
  isFreshSignIn,
  markStepUp,
  requireStepUp,
  stepUpGate,
  stepUpMethodsFor,
} from './stepUp';

const NOW = new Date('2026-10-14T12:00:00Z');
const session = (o: Record<string, unknown> = {}) => ({
  sid: 'sid-1',
  userId: 'user-1',
  revokedAt: null,
  expiresAt: new Date(NOW.getTime() + 86_400_000),
  stepUpAt: new Date(NOW.getTime() - 60_000),
  ...o,
});
const user = { id: 'user-1', sid: 'sid-1' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  mockFindBySid.mockResolvedValue(session());
  mockCountPasskeys.mockResolvedValue(0);
});

describe('getStepUpUntil / requireStepUp', () => {
  it('is satisfied by a stamp inside the window', async () => {
    const until = await getStepUpUntil(user);
    expect(until?.getTime()).toBe(NOW.getTime() - 60_000 + STEP_UP_WINDOW_MS);
    await expect(requireStepUp({ user } as Request)).resolves.toBeUndefined();
  });

  it.each([
    ['a stale stamp', session({ stepUpAt: new Date(NOW.getTime() - STEP_UP_WINDOW_MS - 1) })],
    ['no stamp', session({ stepUpAt: null })],
    ['no session row', null],
    ['a revoked session', session({ revokedAt: new Date() })],
    ['an expired session', session({ expiresAt: new Date(NOW.getTime() - 1) })],
    ["another user's session", session({ userId: 'user-2' })],
  ])('rejects %s with 403 step_up_required', async (_label, row) => {
    mockFindBySid.mockResolvedValue(row);
    expect(await getStepUpUntil(user)).toBeNull();
    await expect(requireStepUp({ user } as Request)).rejects.toMatchObject({
      statusCode: 403,
      message: 'Recent verification required',
      additionalInfo: { code: 'step_up_required' },
    });
  });

  it('answers step_up_unavailable, not step_up_required, for a request with no session id', async () => {
    // The client prompts only on step_up_required; a session-less request could never satisfy it.
    await expect(requireStepUp({ user: { id: 'user-1' } } as Request)).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { code: 'step_up_unavailable' },
    });
    expect(mockFindBySid).not.toHaveBeenCalled();
  });
});

describe('isFreshSignIn', () => {
  const signIn = (o: Record<string, unknown> = {}) =>
    session({ createdVia: 'oauth', createdAt: new Date(NOW.getTime() - 1000), ...o });

  it.each(['otc', 'otc-registration', 'oauth', 'okta', 'saml', 'mfa'])(
    'accepts a session an interactive %s sign-in minted moments ago',
    async createdVia => {
      mockFindBySid.mockResolvedValue(signIn({ createdVia }));
      expect(await isFreshSignIn(user)).toBe(true);
    }
  );

  it.each([
    ...['device', 'oauth-token', 'mfa-setup', 'emergency', 'impersonation', 'identify', 'legacy-migration'].map(
      createdVia => [`a ${createdVia} session`, signIn({ createdVia })] as const
    ),
    ['a session exactly at the window edge', signIn({ createdAt: new Date(NOW.getTime() - FRESH_SIGN_IN_WINDOW_MS) })],
    ['an expired session', signIn({ expiresAt: NOW })],
    ['an impersonated session', signIn({ impersonatedBy: 'admin-1' })],
  ])('refuses %s', async (_label, row) => {
    mockFindBySid.mockResolvedValue(row);
    expect(await isFreshSignIn(user)).toBe(false);
  });
});

describe('stepUpGate', () => {
  const runGate = async (gate: ReturnType<typeof stepUpGate>, req: Partial<Request>) => {
    const next = vi.fn() as unknown as NextFunction & ReturnType<typeof vi.fn>;
    await gate(req as Request, {} as Response, next);
    return next;
  };

  it('passes a stepped-up request through and forwards the 403 otherwise', async () => {
    expect((await runGate(stepUpGate(), { user } as Request)).mock.calls[0]).toEqual([]);
    mockFindBySid.mockResolvedValue(session({ stepUpAt: null }));
    const next = await runGate(stepUpGate(), { user } as Request);
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403, additionalInfo: { code: 'step_up_required' } });
  });

  it('skips the check when the skip predicate holds', async () => {
    mockFindBySid.mockResolvedValue(null);
    const next = await runGate(stepUpGate({ skip: () => true }), { user } as Request);
    expect(next.mock.calls[0]).toEqual([]);
    expect(mockFindBySid).not.toHaveBeenCalled();
  });
});

describe('markStepUp', () => {
  it('stamps the session scoped to the user and returns the window end', async () => {
    mockMarkStepUp.mockResolvedValue(session());
    const until = await markStepUp(user, NOW);
    expect(mockMarkStepUp).toHaveBeenCalledWith('sid-1', 'user-1', NOW);
    expect(until?.getTime()).toBe(NOW.getTime() + STEP_UP_WINDOW_MS);
  });

  it('returns null without a session id or when the session is gone', async () => {
    expect(await markStepUp({ id: 'user-1' }, NOW)).toBeNull();
    mockMarkStepUp.mockResolvedValue(null);
    expect(await markStepUp(user, NOW)).toBeNull();
  });
});

describe('windowMs option', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const aged = (ageMs: number) => session({ stepUpAt: new Date(NOW.getTime() - ageMs) });

  it('accepts a 30-minute-old stamp on a 60-minute window and rejects it on the default window', async () => {
    mockFindBySid.mockResolvedValue(aged(30 * 60_000));
    await expect(requireStepUp({ user } as Request, { windowMs: HOUR_MS })).resolves.toBeUndefined();
    await expect(requireStepUp({ user } as Request)).rejects.toMatchObject({
      additionalInfo: { code: 'step_up_required' },
    });
    expect(await getStepUpUntil(user)).toBeNull();
    expect((await getStepUpUntil(user, NOW, { windowMs: HOUR_MS }))?.getTime()).toBe(NOW.getTime() + 30 * 60_000);
  });

  it('accepts a stamp one millisecond inside the override window and rejects it at the boundary', async () => {
    mockFindBySid.mockResolvedValue(aged(HOUR_MS - 1));
    await expect(requireStepUp({ user } as Request, { windowMs: HOUR_MS })).resolves.toBeUndefined();
    mockFindBySid.mockResolvedValue(aged(HOUR_MS));
    await expect(requireStepUp({ user } as Request, { windowMs: HOUR_MS })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects a stamp older than the override window', async () => {
    mockFindBySid.mockResolvedValue(aged(HOUR_MS + 1));
    await expect(requireStepUp({ user } as Request, { windowMs: HOUR_MS })).rejects.toMatchObject({ statusCode: 403 });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('throws a RangeError for a window of %s', async windowMs => {
    await expect(requireStepUp({ user } as Request, { windowMs })).rejects.toBeInstanceOf(RangeError);
    await expect(getStepUpUntil(user, NOW, { windowMs })).rejects.toBeInstanceOf(RangeError);
  });
});

describe('stepUpMethodsFor', () => {
  const asUser = (o: Record<string, unknown>) => ({ id: 'user-1', ...o }) as never;

  it('offers only the factor to an MFA-enrolled user, adding passkey when one is registered', async () => {
    const enrolled = asUser({ mfa: { totpEnabled: true }, password: 'hash', email: 'a@example.com' });
    expect(await stepUpMethodsFor(enrolled)).toEqual(['totp']);
    mockCountPasskeys.mockResolvedValue(2);
    expect(await stepUpMethodsFor(enrolled)).toEqual(['totp', 'passkey']);
  });

  it('offers only passkey to a passkey-only user, never totp', async () => {
    mockCountPasskeys.mockResolvedValue(1);
    const passkeyOnly = asUser({ mfa: { passkeyEnabled: true }, password: 'hash', email: 'a@example.com' });
    expect(await stepUpMethodsFor(passkeyOnly)).toEqual(['passkey']);
  });

  it('offers password and email to a user without MFA', async () => {
    expect(await stepUpMethodsFor(asUser({ password: 'hash', email: 'a@example.com' }))).toEqual(['password', 'email']);
    expect(await stepUpMethodsFor(asUser({ email: 'a@example.com' }))).toEqual(['email']);
    expect(await stepUpMethodsFor(asUser({ mfa: { totpEnabled: false }, password: 'hash' }))).toEqual(['password']);
  });
});
