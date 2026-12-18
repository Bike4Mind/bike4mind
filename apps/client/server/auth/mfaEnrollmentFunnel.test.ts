import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MfaEnrollmentEvents, type IUserDocument } from '@bike4mind/common';

const { mockEnrollmentRequired, mockLogEvent } = vi.hoisted(() => ({
  mockEnrollmentRequired: vi.fn(),
  mockLogEvent: vi.fn(),
}));

vi.mock('@bike4mind/auth/mfaService/utils', async importOriginal => {
  const root = await import('@bike4mind/services');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    isMfaEnforcementExempt: root.mfaService.isMfaEnforcementExempt,
    userHasMFAConfigured: root.mfaService.userHasMFAConfigured,
  };
});
vi.mock('@bike4mind/services', () => ({
  mfaService: {
    isMfaEnforcementExempt: (user: IUserDocument) => user.isPersona === true,
    userHasMFAConfigured: (user: IUserDocument) => !!user.mfa?.totpEnabled,
  },
}));
vi.mock('@bike4mind/server-utils/auth/mfaEnforcement', () => ({
  isMfaEnrollmentRequired: (...a: unknown[]) => mockEnrollmentRequired(...a),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: (...a: unknown[]) => mockLogEvent(...a),
}));

import { forcedEnrollmentSurface, recordForcedEnrollmentStep, recordMfaEnrollmentEvent } from './mfaEnrollmentFunnel';

const unenrolled = { id: 'u1', mfa: null } as unknown as IUserDocument;
const enrolled = { id: 'u2', mfa: { totpEnabled: true } } as unknown as IUserDocument;
const logger = { error: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  mockEnrollmentRequired.mockResolvedValue(true);
  mockLogEvent.mockResolvedValue(undefined);
});

describe('forcedEnrollmentSurface', () => {
  it('is the sign-in modal for a pending token without a factor, without reading the setting', async () => {
    expect(await forcedEnrollmentSurface(unenrolled, { mfaPending: true })).toBe('signin');
    expect(mockEnrollmentRequired).not.toHaveBeenCalled();
  });

  it('is the enforcement screen for a full session owing enrollment, through the shared requirement check', async () => {
    expect(await forcedEnrollmentSurface(unenrolled, {})).toBe('session');
    expect(mockEnrollmentRequired).toHaveBeenCalledWith(unenrolled);
  });

  it('is not forced when enforcement is off (voluntary setup from the profile)', async () => {
    mockEnrollmentRequired.mockResolvedValue(false);
    expect(await forcedEnrollmentSurface(unenrolled, {})).toBeNull();
  });

  it('records a forced account as forced on the enforcement screen while the setting is off', async () => {
    mockEnrollmentRequired.mockResolvedValue(false);
    const forced = { ...unenrolled, mfaEnforcement: 'force' } as IUserDocument;
    expect(await forcedEnrollmentSurface(forced, {})).toBe('session');
    expect(mockEnrollmentRequired).not.toHaveBeenCalled();
  });

  it('is not forced for a user who already has a factor, or an impersonating admin', async () => {
    expect(await forcedEnrollmentSurface(enrolled, { mfaPending: true })).toBeNull();
    expect(await forcedEnrollmentSurface(unenrolled, { impersonatedBy: 'admin', mfaPending: true })).toBeNull();
  });

  it('is not forced for a test persona, which is exempt from enforcement', async () => {
    const persona = { id: 'p1', mfa: null, isPersona: true } as unknown as IUserDocument;
    expect(await forcedEnrollmentSurface(persona, {})).toBeNull();
    expect(mockEnrollmentRequired).not.toHaveBeenCalled();
  });
});

describe('recordForcedEnrollmentStep', () => {
  it('records the step with the surface and the sign-in it started from', async () => {
    const req = { logger, user: { mfaPending: true, mfaSignIn: { strategy: 'google', createdVia: 'oauth' } } };

    expect(await recordForcedEnrollmentStep(req as never, unenrolled, MfaEnrollmentEvents.SHOWN)).toBe(true);
    expect(mockLogEvent).toHaveBeenCalledExactlyOnceWith({
      userId: 'u1',
      type: MfaEnrollmentEvents.SHOWN,
      metadata: { surface: 'signin', source: 'oauth', strategy: 'google' },
    });
  });

  it('records a session-surface step without a source', async () => {
    await recordForcedEnrollmentStep({ logger, user: {} } as never, unenrolled, MfaEnrollmentEvents.ABANDONED);
    expect(mockLogEvent.mock.calls[0][0]).toEqual({
      userId: 'u1',
      type: MfaEnrollmentEvents.ABANDONED,
      metadata: { surface: 'session' },
    });
  });

  it('records nothing outside forced enrollment', async () => {
    mockEnrollmentRequired.mockResolvedValue(false);
    expect(await recordForcedEnrollmentStep({ logger, user: {} } as never, unenrolled, MfaEnrollmentEvents.SHOWN)).toBe(
      false
    );
    expect(mockLogEvent).not.toHaveBeenCalled();
  });

  it('never throws when the setting read fails', async () => {
    mockEnrollmentRequired.mockRejectedValue(new Error('db down'));
    expect(
      await recordForcedEnrollmentStep({ logger, user: {} } as never, unenrolled, MfaEnrollmentEvents.COMPLETED)
    ).toBe(false);
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('recordMfaEnrollmentEvent', () => {
  it('never throws when the write fails', async () => {
    mockLogEvent.mockRejectedValue(new Error('write failed'));
    await expect(
      recordMfaEnrollmentEvent('u1', MfaEnrollmentEvents.REQUIRED, { surface: 'signin' }, logger)
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });
});
