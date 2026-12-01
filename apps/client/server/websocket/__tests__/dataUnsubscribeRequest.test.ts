import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Regression test for the WS unsubscribe handler's rotation-grace wiring: this path
 * used to compute `isBefore(now + 1 day)` inline, which is true for any past rotation
 * and so trusted a retired JWT_SECRET indefinitely (see secretRotationGrace.ts). Now
 * it delegates to the shared helper - this pins that the helper's return value is what
 * decides whether `previousSecret` is passed to `verifyToken`.
 */

vi.mock('@bike4mind/common', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/common')>()),
  DataUnsubscribeRequestAction: { parse: (x: unknown) => x },
}));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  withWebSocketContext: vi.fn(
    (handler: (event: unknown, context: unknown, logger: unknown) => Promise<unknown>) => handler
  ),
}));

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

const mockFindById = vi.fn();
const mockUpdateOne = vi.fn();
const mockFindBySid = vi.fn();
// The enforceMFA gate in verifyWsAccessToken is covered in its own test; inert here.
vi.mock('@bike4mind/server-utils/auth/mfaEnforcement', () => ({
  isMfaEnrollmentOwed: async () => false,
  MFA_ENROLLMENT_REQUIRED_MESSAGE: 'MFA enrollment required.',
}));
vi.mock('@bike4mind/database', () => ({
  User: { findById: (...args: unknown[]) => mockFindById(...args) },
  QuerySubscription: { updateOne: (...args: unknown[]) => mockUpdateOne(...args) },
  authSessionRepository: { findBySid: (...args: unknown[]) => mockFindBySid(...args) },
}));

// The real classes: the account-state gate throws @bike4mind/common's errors, so a stand-in class would never match.
vi.mock('@bike4mind/server-utils/utils/errors', async () => {
  const { ForbiddenError, NotFoundError, UnauthorizedError } = await import('@bike4mind/common');
  return { ForbiddenError, NotFoundError, UnauthorizedError };
});

vi.mock('sst', () => ({
  Resource: new Proxy({} as Record<string, unknown>, {
    get(_, key) {
      return new Proxy({}, { get: () => `mock-${String(key)}` });
    },
  }),
}));

import { func } from '../dataUnsubscribeRequest';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';

const baseEvent = (accessToken = 'token-123') => ({
  requestContext: { connectionId: 'conn-1' },
  body: JSON.stringify({ action: 'unsubscribe_query', accessToken, subscriptionId: 'sub-1' }),
});
const noopLogger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };

describe('dataUnsubscribeRequest WS handler - rotation grace window', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockVerifyToken.mockReturnValue({ id: 'user-1' });
    mockFindById.mockResolvedValue({ id: 'user-1' });
    mockUpdateOne.mockResolvedValue({ acknowledged: true });
  });

  it('passes the rotated previousKey when the helper reports the rotation is within window', async () => {
    mockFindByKeyName.mockResolvedValue({ rotatedAt: new Date(), previousKey: 'prev-secret' });
    mockIsWithinGraceWindow.mockReturnValue(true);

    await func(baseEvent() as any, {} as any, noopLogger as any);

    expect(mockVerifyToken).toHaveBeenCalledWith('token-123', 'prev-secret');
  });

  it('omits the previous secret when the helper reports the rotation is outside the window', async () => {
    mockFindByKeyName.mockResolvedValue({ rotatedAt: new Date(0), previousKey: 'prev-secret' });
    mockIsWithinGraceWindow.mockReturnValue(false);

    await func(baseEvent() as any, {} as any, noopLogger as any);

    expect(mockVerifyToken).toHaveBeenCalledWith('token-123', undefined);
  });

  it('omits the previous secret when there is no recorded rotation', async () => {
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);

    await func(baseEvent() as any, {} as any, noopLogger as any);

    expect(mockIsWithinGraceWindow).toHaveBeenCalledWith(undefined);
    expect(mockVerifyToken).toHaveBeenCalledWith('token-123', undefined);
  });

  it('pulls the subscriber for the resolved connection once verified', async () => {
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);

    const result = await func(baseEvent() as any, {} as any, noopLogger as any);

    expect(mockUpdateOne).toHaveBeenCalledWith(
      expect.objectContaining({
        'subscribers.connectionId': 'conn-1',
        'subscribers.clientId': 'sub-1',
      }),
      expect.objectContaining({ $pull: expect.any(Object) })
    );
    expect(result).toEqual({ statusCode: 200 });
  });

  it('throws NotFoundError when the decoded user does not exist', async () => {
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockFindById.mockResolvedValue(null);

    await expect(func(baseEvent() as any, {} as any, noopLogger as any)).rejects.toThrow();
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });
});

describe('dataUnsubscribeRequest WS handler - account state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'user-1' });
    mockUpdateOne.mockResolvedValue({ acknowledged: true });
  });

  it.each([
    ['a banned account', { isBanned: true }, ForbiddenError],
    ['a dispute-pending account', { disputePending: true }, ForbiddenError],
    ['a moderation-suspended account', { moderation: { status: 'suspended' } }, ForbiddenError],
  ])('refuses an unsubscribe from %s without touching the subscription', async (_label, state, errorClass) => {
    mockFindById.mockResolvedValue({ id: 'user-1', ...state });

    await expect(func(baseEvent() as any, {} as any, noopLogger as any)).rejects.toBeInstanceOf(errorClass);
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });
});

describe('dataUnsubscribeRequest WS handler - session liveness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindByKeyName.mockResolvedValue(null);
    mockIsWithinGraceWindow.mockReturnValue(false);
    mockVerifyToken.mockReturnValue({ id: 'user-1', sid: 'sid-1' });
    mockFindById.mockResolvedValue({ id: 'user-1' });
    mockUpdateOne.mockResolvedValue({ acknowledged: true });
  });

  it('refuses a token whose session was revoked (logged out) without touching the subscription', async () => {
    mockFindBySid.mockResolvedValue({
      sid: 'sid-1',
      userId: 'user-1',
      revokedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(func(baseEvent() as never, {} as never, noopLogger as never)).rejects.toThrow('Session expired');
    expect(mockFindBySid).toHaveBeenCalledWith('sid-1');
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });
});
