import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockRevokeSession } = vi.hoisted(() => ({ mockRevokeSession: vi.fn() }));

vi.mock('@bike4mind/database/models/auth/AuthSessionModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    authSessionRepository: root.authSessionRepository,
  };
});
vi.mock('@bike4mind/database/models/social/realtimeConnectionRepository', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    realtimeConnectionRepository: root.realtimeConnectionRepository,
  };
});
vi.mock('@bike4mind/services/authSessionService', async importOriginal => {
  const root = await import('@bike4mind/services');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    revokeSession: root.authSessionService.revokeSession,
  };
});
vi.mock('@bike4mind/database', () => ({ authSessionRepository: {}, realtimeConnectionRepository: {} }));
vi.mock('@bike4mind/services', () => ({
  authSessionService: { revokeSession: (...a: unknown[]) => mockRevokeSession(...a) },
}));

import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { refuseBlockedRotatedSession } from './refreshAccountGate';

const USABLE = { isBanned: false, disputePending: false };

describe('refuseBlockedRotatedSession', () => {
  afterEach(() => {
    mockRevokeSession.mockClear();
    mockRevokeSession.mockReset();
  });

  it('lets a usable account through without touching the session', async () => {
    await refuseBlockedRotatedSession({ sid: 'sid-1', user: USABLE });

    expect(mockRevokeSession).not.toHaveBeenCalled();
  });

  it.each([
    ['a banned', { isBanned: true }, ForbiddenError],
    ['a disputed', { disputePending: true }, ForbiddenError],
    ['a suspended', { moderation: { status: 'suspended' } }, ForbiddenError],
  ])('revokes the rotated session and rethrows for %s account', async (_label, state, ErrorClass) => {
    await expect(refuseBlockedRotatedSession({ sid: 'sid-1', user: { ...USABLE, ...state } })).rejects.toBeInstanceOf(
      ErrorClass
    );

    expect(mockRevokeSession).toHaveBeenCalledWith('sid-1', expect.anything());
  });

  it('keeps the refusal, not the revoke failure, when the revoke throws', async () => {
    mockRevokeSession.mockRejectedValue(new Error('db down'));
    const logger = { error: vi.fn() };

    await expect(
      // any: only error() is read off the Logger here.
      refuseBlockedRotatedSession({ sid: 'sid-1', user: { isBanned: true } }, logger as any)
    ).rejects.toBeInstanceOf(ForbiddenError);

    expect(logger.error).toHaveBeenCalled();
  });
});
