import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { hashEmailToken } from '@bike4mind/utils';
import { verifyEmailChange, VerifyEmailChangeParameters, withPreviousEmail } from './verifyEmailChange';
import { BadRequestError } from '@bike4mind/utils';

const baseParams: VerifyEmailChangeParameters = {
  token: 'valid-token-123',
};

describe('verifyEmailChange', () => {
  let mockAdapters: any;
  let mockUser: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockUser = {
      id: 'userId123',
      email: 'oldemail@example.com',
      username: 'testuser',
      emailVerified: true,
      emailVerifiedAt: new Date(Date.now() - 86400000),
      pendingEmail: 'newemail@example.com',
      pendingEmailToken: hashEmailToken('valid-token-123'),
      pendingEmailSentAt: new Date(Date.now() - 60000),
      pendingEmailExpires: new Date(Date.now() + 60000), // Valid for 1 more minute
    };
    mockAdapters = {
      db: {
        users: {
          findByPendingEmailToken: vi.fn().mockResolvedValue(mockUser),
          existsOtherUserWithEmail: vi.fn().mockResolvedValue(false),
          update: vi.fn().mockResolvedValue(undefined),
        },
      },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should verify email change and update user email', async () => {
    const before = Date.now();
    await verifyEmailChange(baseParams, mockAdapters);

    expect(mockAdapters.db.users.findByPendingEmailToken).toHaveBeenCalledWith(baseParams.token);
    expect(mockAdapters.db.users.update).toHaveBeenCalledWith({
      id: 'userId123',
      pendingEmailUsed: true,
      email: 'newemail@example.com',
      previousEmails: ['oldemail@example.com'],
      pendingEmail: null,
      pendingEmailToken: null,
      pendingEmailSentAt: null,
      pendingEmailExpires: null,
      emailVerified: true,
      emailVerifiedAt: expect.any(Date),
      emailVerificationToken: null,
      emailVerificationExpires: null,
      emailVerificationSentAt: null,
    });

    // Check that verifiedAt timestamp is recent
    const updatedUser = mockAdapters.db.users.update.mock.calls[0][0];
    expect(updatedUser.emailVerifiedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(updatedUser.emailVerifiedAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('rejects the stored hash presented as the token', async () => {
    await expect(verifyEmailChange({ token: mockUser.pendingEmailToken }, mockAdapters)).rejects.toThrow(
      'Invalid or expired email change token'
    );
    expect(mockAdapters.db.users.update).not.toHaveBeenCalled();
  });

  it('accepts an unexpired token stored in plaintext before hashing', async () => {
    const legacyToken = '3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e9f0a2b';
    mockUser.pendingEmailToken = legacyToken;
    await expect(verifyEmailChange({ token: legacyToken }, mockAdapters)).resolves.toBe('changed');
  });

  it('should throw BadRequestError if token is not found', async () => {
    mockAdapters.db.users.findByPendingEmailToken.mockResolvedValue(null);
    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow(BadRequestError);
    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow('Invalid or expired email change token');
  });

  it('should throw BadRequestError if user has no pendingEmailSentAt', async () => {
    mockUser.pendingEmailSentAt = null;
    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow(BadRequestError);
    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow('Invalid or expired email change token');
  });

  it('should throw BadRequestError if user has no pendingEmail', async () => {
    mockUser.pendingEmail = null;
    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow(BadRequestError);
    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow('Invalid or expired email change token');
  });

  it('should throw BadRequestError if token is expired', async () => {
    mockUser.pendingEmailExpires = new Date(Date.now() - 60000); // Expired 1 minute ago
    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow(BadRequestError);
    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow(
      'Email change token has expired. Please request a new email change.'
    );
  });

  it('should clear all pending email fields after successful verification', async () => {
    await verifyEmailChange(baseParams, mockAdapters);

    const updatedUser = mockAdapters.db.users.update.mock.calls[0][0];
    expect(updatedUser.pendingEmailToken).toBeNull();
    expect(updatedUser.pendingEmailSentAt).toBeNull();
    expect(updatedUser.pendingEmailExpires).toBeNull();
    expect(updatedUser.pendingEmail).toBeNull();
    expect(updatedUser.email).toBe('newemail@example.com');
  });

  it('should handle token on the exact expiry boundary (still valid)', async () => {
    // Since implementation uses `<`, a token expiring exactly now is still valid
    const now = Date.now();
    mockUser.pendingEmailExpires = new Date(now);
    vi.useFakeTimers();
    vi.setSystemTime(now);

    await expect(verifyEmailChange(baseParams, mockAdapters)).resolves.not.toThrow();
    expect(mockAdapters.db.users.update).toHaveBeenCalled();

    vi.useRealTimers();
  });

  it('should accept token that expires in the future', async () => {
    mockUser.pendingEmailExpires = new Date(Date.now() + 86400000); // Expires in 24 hours
    await expect(verifyEmailChange(baseParams, mockAdapters)).resolves.not.toThrow();
    expect(mockAdapters.db.users.update).toHaveBeenCalled();
  });

  it('should use default 24-hour expiry if pendingEmailExpires is not set', async () => {
    mockUser.pendingEmailExpires = null;
    mockUser.pendingEmailSentAt = new Date(Date.now() - 1000); // 1 second ago

    // Should not throw since within 24 hours
    await expect(verifyEmailChange(baseParams, mockAdapters)).resolves.not.toThrow();
    expect(mockAdapters.db.users.update).toHaveBeenCalled();
  });

  it('should fail with default expiry if more than 24 hours passed', async () => {
    mockUser.pendingEmailExpires = null;
    mockUser.pendingEmailSentAt = new Date(Date.now() - 86400001); // Just over 24 hours ago

    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow(BadRequestError);
    await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow('Email change token has expired');
  });

  it('should mark email as verified with new timestamp', async () => {
    const before = Date.now();
    await verifyEmailChange(baseParams, mockAdapters);

    const updatedUser = mockAdapters.db.users.update.mock.calls[0][0];
    expect(updatedUser.emailVerified).toBe(true);
    expect(updatedUser.emailVerifiedAt).toBeInstanceOf(Date);
    expect(updatedUser.emailVerifiedAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  describe('address availability at verify time', () => {
    const burnedToken = {
      id: 'userId123',
      pendingEmailUsed: true,
      pendingEmail: null,
      pendingEmailToken: null,
      pendingEmailSentAt: null,
      pendingEmailExpires: null,
    };

    it('stores the new address trimmed and lowercased', async () => {
      mockUser.pendingEmail = '  New.Email@Example.COM ';
      await expect(verifyEmailChange(baseParams, mockAdapters)).resolves.toBe('changed');

      expect(mockAdapters.db.users.existsOtherUserWithEmail).toHaveBeenCalledWith('new.email@example.com', 'userId123');
      expect(mockAdapters.db.users.update.mock.calls[0][0].email).toBe('new.email@example.com');
    });

    it('burns the token and reports unavailable when another user holds the address', async () => {
      mockAdapters.db.users.existsOtherUserWithEmail.mockResolvedValue(true);

      await expect(verifyEmailChange(baseParams, mockAdapters)).resolves.toBe('unavailable');
      expect(mockAdapters.db.users.update).toHaveBeenCalledTimes(1);
      expect(mockAdapters.db.users.update).toHaveBeenCalledWith(burnedToken);
    });

    it('maps a duplicate-key error on email to the same conflict without a burn write', async () => {
      mockAdapters.db.users.update.mockRejectedValueOnce(
        Object.assign(new Error('E11000'), { code: 11000, keyPattern: { email: 1 } })
      );

      await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toThrow(
        'This email address is no longer available.'
      );
      expect(mockAdapters.db.users.update).toHaveBeenCalledTimes(1);
    });

    it('rethrows a duplicate-key error on another field unchanged', async () => {
      const error = Object.assign(new Error('E11000'), { code: 11000, keyPattern: { username: 1 } });
      mockAdapters.db.users.update.mockRejectedValueOnce(error);

      await expect(verifyEmailChange(baseParams, mockAdapters)).rejects.toBe(error);
      expect(mockAdapters.db.users.update).toHaveBeenCalledTimes(1);
    });
  });
});

describe('withPreviousEmail', () => {
  it('keeps every earlier address, normalised and once, without the new one', () => {
    expect(withPreviousEmail(['first@example.com'], ' Second@Example.com ', 'third@example.com')).toEqual([
      'first@example.com',
      'second@example.com',
    ]);
    expect(withPreviousEmail(['back@example.com'], 'Here@example.com', 'back@example.com')).toEqual([
      'here@example.com',
    ]);
  });

  it('compares the new address normalised', () => {
    expect(withPreviousEmail(['back@example.com'], 'here@example.com', ' Back@Example.com ')).toEqual([
      'here@example.com',
    ]);
  });

  it('records nothing for an account that had no address', () => {
    expect(withPreviousEmail(undefined, null, 'new@example.com')).toEqual([]);
  });
});
