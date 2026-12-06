import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  revokeUserSessions: vi.fn(),
  issueBrowserSession: vi.fn(),
  consumeFirstLandingPath: vi.fn(),
  logAuthAudit: vi.fn(),
  logSecondFactorSignIn: vi.fn(),
  recordForcedEnrollmentStep: vi.fn(),
  signInOrigin: undefined as unknown,
}));

vi.mock('@bike4mind/services', () => ({ userService: { revokeUserSessions: mocks.revokeUserSessions } }));
vi.mock('@bike4mind/database', () => ({
  userRepository: {},
  authSessionRepository: {},
  realtimeConnectionRepository: {},
}));
vi.mock('@server/auth/issueSession', () => ({ issueBrowserSession: mocks.issueBrowserSession }));
vi.mock('@server/auth/firstLandingPath', () => ({ consumeFirstLandingPath: mocks.consumeFirstLandingPath }));
vi.mock('@server/utils/authAudit', () => ({ logAuthAudit: mocks.logAuthAudit }));
vi.mock('@server/auth/signInSecondFactor', () => ({
  readSignInOrigin: () => mocks.signInOrigin,
  logSecondFactorSignIn: mocks.logSecondFactorSignIn,
}));
vi.mock('@server/auth/mfaEnrollmentFunnel', () => ({ recordForcedEnrollmentStep: mocks.recordForcedEnrollmentStep }));

import { completeMfaEnrollment } from '../completeMfaEnrollment';

const call = () => completeMfaEnrollment({ logger: {} } as never, {} as never, { id: 'u1' } as never);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.revokeUserSessions.mockResolvedValue(4);
  mocks.issueBrowserSession.mockResolvedValue({ accessToken: 'full-access' });
  mocks.consumeFirstLandingPath.mockResolvedValue('/some/route');
  mocks.signInOrigin = { createdVia: 'otc' };
});

describe('completeMfaEnrollment', () => {
  it('consumes the landing after the session is issued and returns it', async () => {
    const result = await call();

    expect(result).toEqual({ accessToken: 'full-access', firstLandingPath: '/some/route' });
    expect(mocks.consumeFirstLandingPath).toHaveBeenCalledWith('u1');
    expect(mocks.issueBrowserSession.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.consumeFirstLandingPath.mock.invocationCallOrder[0]
    );
  });

  it('leaves the landing alone when enrolling from an existing session', async () => {
    mocks.signInOrigin = undefined;

    const result = await call();

    expect(result).toEqual({ accessToken: 'full-access', firstLandingPath: null });
    expect(mocks.consumeFirstLandingPath).not.toHaveBeenCalled();
  });

  it('does not consume when the session cannot be issued', async () => {
    mocks.issueBrowserSession.mockRejectedValue(new Error('issue failed'));

    await expect(call()).rejects.toThrow('issue failed');
    expect(mocks.consumeFirstLandingPath).not.toHaveBeenCalled();
  });
});
