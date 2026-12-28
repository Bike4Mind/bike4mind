import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { registerUser, registerViaOTC, RegisterUserParameters } from './register';
import { BadRequestError } from '@bike4mind/utils';
import {
  CURRENT_POLICY_VERSION,
  RegInviteSource,
  RegInviteStatusType,
  PENDING_FREE_CREDITS_TAG,
  RESERVED_USERNAME_MESSAGE,
} from '@bike4mind/common';
import * as creditService from '../creditService';
import { callerTransactionSession } from './callerTransaction';

// Lets a test pin the release outcome; every other test runs the real release.
const releaseOverride = vi.hoisted(() => ({ result: null as null | Record<string, unknown> }));
vi.mock('./freeCredits', async importOriginal => {
  const actual = await importOriginal<typeof import('./freeCredits')>();
  return {
    ...actual,
    releasePendingFreeCredits: (...args: Parameters<typeof actual.releasePendingFreeCredits>) =>
      releaseOverride.result ? Promise.resolve(releaseOverride.result) : actual.releasePendingFreeCredits(...args),
  };
});

vi.mock('./callerTransaction', async importOriginal => ({
  ...(await importOriginal<typeof import('./callerTransaction')>()),
  callerTransactionSession: vi.fn(() => undefined),
}));

const baseParams: RegisterUserParameters = {
  username: 'testuser',
  email: 'test@example.com',
  name: 'Test User',
  inviteCode: 'INVITE123',
  password: 'password123',
  acceptedPolicyVersion: CURRENT_POLICY_VERSION,
  ageAttestation: true,
  metadata: {
    loginTime: new Date(),
    userAgent: 'test-agent',
    browser: 'Chrome',
    operatingSystem: 'macOS',
    deviceType: 'desktop',
    screenResolution: '1920x1080',
    viewportSize: '1920x1080',
    colorDepth: 24,
    pixelDepth: 24,
    devicePixelRatio: 2,
    ip: '127.0.0.1',
    location: 'Testland',
  },
};

describe('registerUser', () => {
  let mockAdapters: any;
  let mockInvite: any;
  let mockSettings: any;
  let mockAddCredits: any;

  beforeEach(() => {
    vi.resetAllMocks();
    mockInvite = {
      id: 'invite-1',
      code: 'INVITE123',
      used: null,
      userId: 'inviterId',
      status: RegInviteStatusType.open,
      unlimitedUse: false,
      usageHistory: [],
    };
    mockSettings = { settingValue: 'tag1,tag2' };

    mockAddCredits = vi.fn(async ({ credits }: { credits: number }) => ({
      creditHolder: { id: 'newUserId', currentCredits: 10 },
      creditTransactionId: 'tx-1',
      creditsAdded: credits,
    }));
    vi.spyOn(creditService, 'addCreditsWithLedgerRow').mockImplementation(mockAddCredits);

    mockAdapters = {
      db: {
        users: {
          findByUsernameOrEmail: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockImplementation(async (user: any) => ({ ...user, id: 'newUserId' })),
          incrementCredits: vi.fn().mockResolvedValue({ id: 'newUserId', currentCredits: 10 }),
        },
        adminSettings: {
          findBySettingName: vi.fn().mockImplementation((name: string) => {
            if (name === 'defaultTags') return Promise.resolve(mockSettings);
            return Promise.resolve(null);
          }),
        },
        registrationInvites: {
          findByCode: vi.fn().mockResolvedValue(mockInvite),
          update: vi.fn().mockResolvedValue(undefined),
          claimUnused: vi.fn().mockResolvedValue(true),
          releaseClaim: vi.fn().mockResolvedValue(undefined),
          reopenUnlessClosed: vi.fn().mockResolvedValue(undefined),
        },
        creditTransactions: {
          createTransaction: vi.fn().mockResolvedValue({ id: 'transactionId', type: 'generic_add' }),
          findOne: vi.fn().mockResolvedValue(null),
        },
      },
      logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    };
  });

  it.each([
    [null, 1000, null],
    [1000, 1000, null],
    [2500, 2500, 2500],
  ])('resolves invite quota %s through the shared allocator', async (startingStorage, limit, override) => {
    mockInvite.startingStorage = startingStorage;
    const result = await registerUser(baseParams, mockAdapters);
    expect(result.storageLimit).toBe(limit);
    expect(result.storageLimitOverride).toBe(override);
  });

  it('keeps matched subscriber priority over an invite allocation', async () => {
    mockInvite.email = baseParams.email;
    mockInvite.startingStorage = 2500;
    mockAdapters.db.subscribers = {
      findByEmail: vi.fn().mockResolvedValue({ inviteCode: baseParams.inviteCode, startingStorage: null }),
    };
    const result = await registerUser(baseParams, mockAdapters);
    expect(result.storageLimit).toBe(1000);
    expect(result.storageLimitOverride).toBeNull();
  });

  it.each([
    ['username', { username: baseParams.username, email: 'other@example.com' }],
    ['email', { username: 'someone-else', email: baseParams.email }],
  ])('names the taken %s', async (field, existing) => {
    mockAdapters.db.users.findByUsernameOrEmail.mockResolvedValue(existing);
    await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow(`This ${field} is already registered`);
  });

  it('treats an unreadable open-registration setting as closed', async () => {
    mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) =>
      name === 'allowOpenRegistration' ? { settingValue: { not: 'a flag' } } : null
    );
    await expect(registerUser({ ...baseParams, inviteCode: undefined }, mockAdapters)).rejects.toMatchObject({
      message: 'An invite code is required to register',
      additionalInfo: { field: 'inviteCode' },
    });
  });

  it('keeps the invite allocation when no subscriber matches the invite email', async () => {
    mockInvite.email = baseParams.email;
    mockInvite.startingStorage = 2500;
    mockAdapters.db.subscribers = { findByEmail: vi.fn().mockResolvedValue(null) };
    const result = await registerUser(baseParams, mockAdapters);
    expect(result.storageLimitOverride).toBe(2500);
  });

  it('takes the credits of a matched subscriber', async () => {
    mockInvite.email = baseParams.email;
    mockInvite.startingCredits = 5;
    mockAdapters.db.subscribers = {
      findByEmail: vi.fn().mockResolvedValue({ inviteCode: baseParams.inviteCode, startingCredits: 300 }),
    };
    await registerUser(baseParams, mockAdapters);
    expect(mockAdapters.db.users.create.mock.calls[0][0].pendingCreditGrant).toBe(300);
  });

  it('stores the signup network it is given', async () => {
    const signupMeta = { ip: '203.0.113.7', capturedAt: new Date() };
    await registerUser(baseParams, { ...mockAdapters, signupMeta });
    expect(mockAdapters.db.users.create.mock.calls[0][0].signupMeta).toBe(signupMeta);
  });

  it('rethrows a failed invite redemption when no package redemption needs releasing', async () => {
    mockAdapters.db.registrationInvites.update.mockRejectedValue(new Error('write failed'));
    await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('write failed');
  });

  it('adds the invite code tags to the default tags', async () => {
    mockInvite.tags = ['invite-tag', 'tag1'];
    const result = await registerUser(baseParams, mockAdapters);
    expect(result.tags).toEqual(expect.arrayContaining(['tag1', 'tag2', 'invite-tag']));
    expect(result.tags!.filter(t => t === 'tag1')).toHaveLength(1);
  });

  it('keeps the invite allocation when the subscriber lookup fails', async () => {
    mockInvite.email = baseParams.email;
    mockInvite.startingStorage = 2500;
    mockAdapters.db.subscribers = { findByEmail: vi.fn().mockRejectedValue(new Error('db down')) };
    const result = await registerUser(baseParams, mockAdapters);
    expect(result.storageLimitOverride).toBe(2500);
    expect(mockAdapters.logger.warn).toHaveBeenCalledWith(expect.stringContaining('subscriber allocations'));
  });

  it('registers a new user with valid data and invite, deferring credits until email is proven', async () => {
    mockInvite.startingCredits = 10;
    const result = await registerUser(baseParams, mockAdapters);
    expect(result).toMatchObject({ username: baseParams.username, email: baseParams.email, name: baseParams.name });
    expect(mockAdapters.db.users.create).toHaveBeenCalledWith(
      expect.objectContaining({ username: baseParams.username })
    );
    // invite credits are NOT granted at registration - the resolved amount is
    // persisted as a pending grant, released only once email ownership is proven
    // (registerViaOTC immediately, or the email-verify route for legacy flows).
    expect(mockAddCredits).not.toHaveBeenCalled();
    const createdUser = mockAdapters.db.users.create.mock.calls[0][0];
    expect(createdUser.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(createdUser.pendingCreditGrant).toBe(10);
    // This path is OTC-only (the sole caller always passes password: ''), so the
    // account is passwordless by construction regardless of what `password` was set to here.
    expect(createdUser.hasUsablePassword).toBe(false);
    expect(mockAdapters.db.registrationInvites.update).toHaveBeenCalledTimes(1);
    expect(mockAdapters.db.registrationInvites.update.mock.calls[0][0]).toStrictEqual({
      id: 'invite-1',
      usageHistory: [{ userId: 'newUserId', usedAt: expect.any(Date) }],
      used: expect.any(Date),
      usedbyId: 'newUserId',
      status: RegInviteStatusType.used,
    });
    const limitedInvite = mockAdapters.db.registrationInvites.update.mock.calls[0][0];
    expect(limitedInvite.used).toBe(limitedInvite.usageHistory[0].usedAt);
    expect(mockAdapters.db.registrationInvites.update.mock.calls[0][1]).toBeUndefined();
  });

  describe('grant package invites', () => {
    let grantPackages: Record<'findById' | 'reserveRedemption' | 'releaseRedemption' | 'isInboxClaimed', Mock>;
    const pkg = {
      id: 'pkg-1',
      name: 'Synthetic package',
      credits: 100,
      storageMb: 2500,
      tags: ['pkg-tag'],
      totalCap: 1,
      dailyCap: null,
      redeemedTotal: 0,
      capHits: 0,
      active: true,
      createdBy: 'synthetic-admin',
    };
    const release = vi.fn();

    beforeEach(() => {
      release.mockResolvedValue(undefined);
      mockInvite.grantPackageId = 'pkg-1';
      mockInvite.startingCredits = 7;
      grantPackages = {
        findById: vi.fn().mockResolvedValue({ ...pkg }),
        reserveRedemption: vi.fn().mockResolvedValue({ outcome: 'reserved', release }),
        releaseRedemption: vi.fn(),
        isInboxClaimed: vi.fn().mockResolvedValue(false),
      };
      mockAdapters.db.grantPackages = grantPackages;
    });

    it('adds the package entitlement keys to the account tags', async () => {
      grantPackages.findById.mockResolvedValue({ ...pkg, entitlements: ['partner:pro'] });
      await registerUser(baseParams, mockAdapters);
      const created = mockAdapters.db.users.create.mock.calls[0][0];
      expect(created.tags).toEqual(expect.arrayContaining(['pkg-tag', 'partner:pro']));
    });

    it('takes credits, storage and tags from the package and records the redemption', async () => {
      await registerUser(baseParams, mockAdapters);
      const created = mockAdapters.db.users.create.mock.calls[0][0];
      expect(created.pendingCreditGrant).toBe(100);
      expect(created.storageLimitOverride).toBe(2500);
      expect(created.tags).toEqual(expect.arrayContaining(['pkg-tag', PENDING_FREE_CREDITS_TAG]));
      expect(created.grantPackageId).toBe('pkg-1');
      expect(grantPackages.reserveRedemption).toHaveBeenCalledWith('pkg-1', 'newUserId');
      expect(grantPackages.isInboxClaimed).toHaveBeenCalledWith('test@example.com');
    });

    it('stamps the package landing as the one-time first landing', async () => {
      grantPackages.findById.mockResolvedValue({ ...pkg, landingPath: '/from/package' });
      await registerUser(baseParams, mockAdapters);
      expect(mockAdapters.db.users.create.mock.calls[0][0].firstLandingPath).toBe('/from/package');
    });

    it('lets the invite landing win over the package landing', async () => {
      grantPackages.findById.mockResolvedValue({ ...pkg, landingPath: '/from/package' });
      mockInvite.landingPath = '/from/invite';
      await registerUser(baseParams, mockAdapters);
      expect(mockAdapters.db.users.create.mock.calls[0][0].firstLandingPath).toBe('/from/invite');
    });

    it('stamps no landing when neither the invite nor the package sets one', async () => {
      await registerUser(baseParams, mockAdapters);
      expect(mockAdapters.db.users.create.mock.calls[0][0]).not.toHaveProperty('firstLandingPath');
    });

    it('stores a 0-credit package amount instead of leaving it to the default grant', async () => {
      grantPackages.findById.mockResolvedValue({ ...pkg, credits: 0 });
      await registerUser(baseParams, mockAdapters);
      const created = mockAdapters.db.users.create.mock.calls[0][0];
      expect(created.pendingCreditGrant).toBe(0);
      expect(created.tags).not.toContain(PENDING_FREE_CREDITS_TAG);
    });

    it('keeps the pre-package rules for a legacy package', async () => {
      grantPackages.findById.mockResolvedValue({ ...pkg, credits: 7, legacy: true });
      grantPackages.isInboxClaimed.mockResolvedValue(true);
      await registerUser(baseParams, mockAdapters);
      const created = mockAdapters.db.users.create.mock.calls[0][0];
      expect(created.pendingCreditGrant).toBe(7);
      expect(created.grantPackageId).toBeUndefined();
      expect(grantPackages.isInboxClaimed).not.toHaveBeenCalled();
      expect(grantPackages.reserveRedemption).toHaveBeenCalledWith('pkg-1', 'newUserId');
    });

    it('enrolls the staged signup grant for a 0-credit legacy package', async () => {
      grantPackages.findById.mockResolvedValue({ ...pkg, credits: 0, legacy: true });
      await registerUser(baseParams, mockAdapters);
      const created = mockAdapters.db.users.create.mock.calls[0][0];
      expect(created.signupGrant).toMatchObject({ signupCredits: expect.any(Number) });
      expect(created.pendingCreditGrant).toBeNull();
      expect(created.tags).toContain(PENDING_FREE_CREDITS_TAG);
      expect(grantPackages.isInboxClaimed).not.toHaveBeenCalled();
    });

    it.each([
      ['total_cap', 'This invite code has reached its signup limit'],
      ['daily_cap', 'This invite code has reached its signup limit for today, please try again tomorrow'],
    ])('refuses the signup naming the %s cap and leaves the invite unused', async (reason, message) => {
      grantPackages.reserveRedemption.mockResolvedValue({ outcome: 'refused', reason });
      await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow(
        new BadRequestError(message, { field: 'inviteCode' })
      );
      expect(mockAdapters.db.registrationInvites.update).not.toHaveBeenCalled();
      const [[claimedId, claimedAt]] = mockAdapters.db.registrationInvites.claimUnused.mock.calls;
      expect(mockAdapters.db.registrationInvites.releaseClaim).toHaveBeenCalledWith(
        claimedId,
        claimedAt,
        expect.any(String)
      );
    });

    it('refuses an alias of an inbox that already took a signup grant before creating the account', async () => {
      grantPackages.isInboxClaimed.mockResolvedValue(true);
      const refusal = registerUser({ ...baseParams, email: 'Te.St+x@gmail.com' }, mockAdapters);
      await expect(refusal).rejects.toThrow('This inbox has already received a signup grant');
      // About the email, not the code, so the register form must not pin it on the invite field.
      await expect(refusal).rejects.toMatchObject({ additionalInfo: undefined });
      expect(grantPackages.isInboxClaimed).toHaveBeenCalledWith('test@gmail.com');
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('rejects an invite whose package is missing as an invalid code', async () => {
      grantPackages.findById.mockResolvedValue(null);
      await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('Invalid invite code');
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('rejects a package invite when no package lookup is available', async () => {
      delete mockAdapters.db.grantPackages;
      await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('Invalid invite code');
    });

    it('rejects an invite whose package has expired', async () => {
      grantPackages.findById.mockResolvedValue({ ...pkg, expiresAt: new Date(Date.now() - 1000) });
      await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('expired');
    });

    it('adds no tags for a package without any', async () => {
      grantPackages.findById.mockResolvedValue({ ...pkg, tags: undefined });
      await registerUser(baseParams, mockAdapters);
      expect(mockAdapters.db.users.create.mock.calls[0][0].tags).not.toContain('pkg-tag');
    });

    it('rejects an invite whose package was deactivated', async () => {
      grantPackages.findById.mockResolvedValue({ ...pkg, active: false });
      await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow(
        new BadRequestError('This invite code is no longer active', { field: 'inviteCode' })
      );
    });

    it('ignores a package id on a referral invite', async () => {
      mockInvite.source = RegInviteSource.referral;
      await registerUser(baseParams, mockAdapters);
      expect(grantPackages.findById).not.toHaveBeenCalled();
      expect(grantPackages.reserveRedemption).not.toHaveBeenCalled();
      expect(mockAdapters.db.users.create.mock.calls[0][0].grantPackageId).toBeUndefined();
    });

    it('releases the redemption when marking the invite used throws', async () => {
      mockAdapters.db.registrationInvites.update.mockRejectedValue(new Error('write failed'));
      await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('write failed');
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  describe('invite-only OTC registration', () => {
    it('redeems an email-bound invite and verifies the account', async () => {
      mockInvite.email = baseParams.email;
      mockInvite.startingCredits = 10;
      mockAdapters.db.users.update = vi.fn().mockResolvedValue(undefined);
      mockAdapters.db.creditTransactions = undefined;
      const result = await registerViaOTC({ ...baseParams, password: '' }, mockAdapters);
      expect(result).toMatchObject({ email: baseParams.email, emailVerified: true });
      expect(mockAdapters.db.registrationInvites.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: mockInvite.id, status: RegInviteStatusType.used }),
        undefined
      );
    });

    it.each([
      [{ email: 'other@example.com' }, 'This invite code was issued for a different email address'],
      [{ used: new Date() }, 'Invite code already used'],
      [{ expiresAt: new Date(0) }, 'Invite code has expired'],
    ])('rejects an unusable invite %j', async (patch, message) => {
      Object.assign(mockInvite, patch);
      await expect(registerViaOTC({ ...baseParams, password: '' }, mockAdapters)).rejects.toThrow(message);
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
      expect(mockAdapters.db.registrationInvites.update).not.toHaveBeenCalled();
    });
  });

  describe('reserved username prefix', () => {
    const withSyntheticDomains = (domains: string) => {
      const base = mockAdapters.db.adminSettings.findBySettingName.getMockImplementation();
      mockAdapters.db.adminSettings.findBySettingName.mockImplementation((name: string) =>
        name === 'syntheticUserEmailDomains' ? Promise.resolve({ settingValue: domains }) : base(name)
      );
    };

    it.each([
      'persona-alice',
      'Persona-Alice',
      '  PERSONA-alice',
      '\u0440\u0435rs\u043ena-alice',
      '\uff50ersona-alice',
    ])('rejects %j for an ordinary signup with the reserved-name message', async username => {
      const error = await registerUser({ ...baseParams, username }, mockAdapters).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BadRequestError);
      expect((error as Error).message).toBe(RESERVED_USERNAME_MESSAGE);
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('rejects it when the email is on a domain that is not configured as synthetic', async () => {
      withSyntheticDomains('test.example');
      await expect(
        registerUser({ ...baseParams, username: 'persona-alice', email: 'alice@example.com' }, mockAdapters)
      ).rejects.toThrow(RESERVED_USERNAME_MESSAGE);
    });

    it('allows it when the proven email is on a configured synthetic test domain', async () => {
      withSyntheticDomains('@Test.Example, qa.example.org');
      const result = await registerUser(
        { ...baseParams, username: 'persona-alice', email: 'alice@sub.test.example' },
        mockAdapters
      );
      expect(result.username).toBe('persona-alice');
    });

    it('rejects it when the settings read fails', async () => {
      mockAdapters.db.adminSettings.findBySettingName.mockImplementation((name: string) =>
        name === 'syntheticUserEmailDomains' ? Promise.reject(new Error('db down')) : Promise.resolve(null)
      );
      await expect(
        registerUser({ ...baseParams, username: 'persona-alice', email: 'alice@test.example' }, mockAdapters)
      ).rejects.toThrow(RESERVED_USERNAME_MESSAGE);
    });

    it('leaves names that only contain the word alone', async () => {
      const result = await registerUser({ ...baseParams, username: 'personal-site' }, mockAdapters);
      expect(result.username).toBe('personal-site');
    });
  });

  // --- disposable-email blocking ---
  describe('disposable-email blocking', () => {
    it('rejects registration with a disposable-domain email', async () => {
      const params = { ...baseParams, email: 'burner@mailinator.com' };
      await expect(registerUser(params, mockAdapters)).rejects.toThrow('This email domain is not allowed');
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('rejects a subdomain of a disposable domain', async () => {
      const params = { ...baseParams, email: 'burner@anything.mailinator.com' };
      await expect(registerUser(params, mockAdapters)).rejects.toThrow('This email domain is not allowed');
    });

    it('rejects disposable domains regardless of email casing', async () => {
      const params = { ...baseParams, email: 'Burner@MAILINATOR.COM' };
      await expect(registerUser(params, mockAdapters)).rejects.toThrow('This email domain is not allowed');
    });

    it('rejects the fully-qualified (trailing-dot) disposable form', async () => {
      const params = { ...baseParams, email: 'burner@mailinator.com.' };
      await expect(registerUser(params, mockAdapters)).rejects.toThrow('This email domain is not allowed');
    });

    it('allows a disposable email when blockDisposableEmails is switched OFF', async () => {
      mockAdapters.db.adminSettings.findBySettingName = vi.fn().mockImplementation((name: string) => {
        if (name === 'defaultTags') return Promise.resolve(mockSettings);
        if (name === 'blockDisposableEmails') return Promise.resolve({ settingValue: 'false' });
        return Promise.resolve(null);
      });
      const params = { ...baseParams, email: 'burner@mailinator.com' };
      await expect(registerUser(params, mockAdapters)).resolves.toBeDefined();
    });

    it('rejects an email on an admin-blocked domain even with blockDisposableEmails OFF', async () => {
      mockAdapters.db.adminSettings.findBySettingName = vi.fn().mockImplementation((name: string) => {
        if (name === 'blockedEmailDomains') return Promise.resolve({ settingValue: ['kashre.com'] });
        if (name === 'blockDisposableEmails') return Promise.resolve({ settingValue: 'false' });
        return Promise.resolve(null);
      });
      const params = { ...baseParams, email: 'x@np.kashre.com' };
      await expect(registerUser(params, mockAdapters)).rejects.toThrow('This email domain is not allowed');
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('rejects a domain on a refreshed reject-tier list carried by db.signupProtection', async () => {
      mockAdapters.db.signupProtection = {
        repository: {
          disposableSources: vi.fn().mockResolvedValue(['curated']),
          isOrganizationDomain: vi.fn().mockResolvedValue(false),
        },
      };
      const params = { ...baseParams, email: 'x@listed-burner.test' };
      await expect(registerUser(params, mockAdapters)).rejects.toThrow('This email domain is not allowed');
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('rejects a domain whose hold refuses signups, through db.signupProtection', async () => {
      mockAdapters.db.signupProtection = {
        repository: { isOrganizationDomain: vi.fn().mockResolvedValue(false) },
        findDomainsRefusingSignups: vi.fn(async (domains: string[]) => new Set(domains)),
      };
      const params = { ...baseParams, email: 'x@held-co.test' };
      await expect(registerUser(params, mockAdapters)).rejects.toThrow('This email domain is not allowed');
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('rejects a malformed email address', async () => {
      const params = { ...baseParams, email: 'not-an-email' };
      await expect(registerUser(params, mockAdapters)).rejects.toThrow('Invalid email address');
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });
  });

  // --- invite/credit tie: email-bound invites ---
  describe('email-bound invites', () => {
    it('rejects registration when the invite is bound to a different email', async () => {
      mockAdapters.db.registrationInvites.findByCode.mockResolvedValue({
        ...mockInvite,
        email: 'someone-else@example.com',
      });
      await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow(
        'This invite code was issued for a different email address'
      );
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('accepts when the invite email matches case-insensitively', async () => {
      mockAdapters.db.registrationInvites.findByCode.mockResolvedValue({
        ...mockInvite,
        email: 'Test@Example.COM',
      });
      await expect(registerUser(baseParams, mockAdapters)).resolves.toBeDefined();
    });

    it('does not enforce binding for invites without an email (admin bulk codes)', async () => {
      // default mockInvite has no email field
      await expect(registerUser(baseParams, mockAdapters)).resolves.toBeDefined();
    });
  });

  describe('inviter attribution and invite quota', () => {
    const createdUser = () => mockAdapters.db.users.create.mock.calls[0][0];

    it('saves the sender of a referral invite on the new user', async () => {
      mockAdapters.db.registrationInvites.findByCode.mockResolvedValue({
        ...mockInvite,
        email: baseParams.email,
        source: RegInviteSource.referral,
      });
      await registerUser(baseParams, mockAdapters);
      expect(createdUser().referredByUserId).toBe('inviterId');
    });

    it('leaves the inviter unset for an email-bound, non-unlimited invite an admin issued (no referral source)', async () => {
      mockAdapters.db.registrationInvites.findByCode.mockResolvedValue({
        ...mockInvite,
        email: baseParams.email,
        unlimitedUse: false,
      });
      await registerUser(baseParams, mockAdapters);
      expect(createdUser().referredByUserId).toBeNull();
    });

    it('leaves the inviter unset for an admin bulk code (no email)', async () => {
      await registerUser(baseParams, mockAdapters);
      expect(createdUser().referredByUserId).toBeNull();
    });

    it('leaves the inviter unset for an unlimited code, even with an email', async () => {
      mockAdapters.db.registrationInvites.findByCode.mockResolvedValue({
        ...mockInvite,
        email: baseParams.email,
        source: RegInviteSource.referral,
        unlimitedUse: true,
      });
      await registerUser(baseParams, mockAdapters);
      expect(createdUser().referredByUserId).toBeNull();
    });

    it('leaves the inviter unset when there is no invite code', async () => {
      const findBySettingName = mockAdapters.db.adminSettings.findBySettingName;
      mockAdapters.db.adminSettings.findBySettingName = vi
        .fn()
        .mockImplementation((name: string) =>
          name === 'allowOpenRegistration' ? Promise.resolve({ settingValue: true }) : findBySettingName(name)
        );
      await registerUser({ ...baseParams, inviteCode: undefined }, mockAdapters);
      expect(createdUser().referredByUserId).toBeNull();
    });

    it('starts a new user with 3 invites when the setting is unset', async () => {
      await registerUser(baseParams, mockAdapters);
      expect(createdUser().numReferralsAvailable).toBe(3);
    });

    it.each([-1, 2.5, 'abc', 5000])('falls back to 3 invites when ReferralInvitesPerUser is %s', async configured => {
      const findBySettingName = mockAdapters.db.adminSettings.findBySettingName;
      mockAdapters.db.adminSettings.findBySettingName = vi
        .fn()
        .mockImplementation((name: string) =>
          name === 'ReferralInvitesPerUser' ? Promise.resolve({ settingValue: configured }) : findBySettingName(name)
        );
      await registerUser(baseParams, mockAdapters);
      expect(createdUser().numReferralsAvailable).toBe(3);
    });

    it('starts a new user with the configured number of invites, including 0', async () => {
      const findBySettingName = mockAdapters.db.adminSettings.findBySettingName;
      for (const configured of [7, 0]) {
        mockAdapters.db.users.create.mockClear();
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue({ ...mockInvite });
        mockAdapters.db.adminSettings.findBySettingName = vi
          .fn()
          .mockImplementation((name: string) =>
            name === 'ReferralInvitesPerUser' ? Promise.resolve({ settingValue: configured }) : findBySettingName(name)
          );
        await registerUser(baseParams, mockAdapters);
        expect(createdUser().numReferralsAvailable).toBe(configured);
      }
    });
  });

  it.each([
    ['unset', undefined],
    ['0', 0],
  ])('enrolls the staged grant when an admin code sizes no credits (startingCredits %s)', async (_label, starting) => {
    mockInvite.startingCredits = starting;
    await registerUser(baseParams, mockAdapters);
    const createdUser = mockAdapters.db.users.create.mock.calls[0][0];
    expect(createdUser.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(createdUser.pendingCreditGrant).toBeNull();
    expect(createdUser.signupGrant).toMatchObject({ stage: 'pending_email', creditsReleased: 0 });
  });

  it('pays an invite-sized amount flat rather than enrolling it', async () => {
    mockInvite.startingCredits = 25;
    await registerUser(baseParams, mockAdapters);
    const createdUser = mockAdapters.db.users.create.mock.calls[0][0];
    expect(createdUser.pendingCreditGrant).toBe(25);
    expect(createdUser.signupGrant).toBeUndefined();
  });

  it('throws if username or email already exists', async () => {
    mockAdapters.db.users.findByUsernameOrEmail.mockResolvedValue({
      username: baseParams.username,
      email: baseParams.email,
    });
    await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow(BadRequestError);
  });

  it('rejects a username outside the allowed characters before any lookup', async () => {
    await expect(registerUser({ ...baseParams, username: '<b>x</b>' }, mockAdapters)).rejects.toThrow(
      "Usernames can contain letters, numbers, spaces and . _ - ' (up to 64 characters)."
    );
    expect(mockAdapters.db.users.findByUsernameOrEmail).not.toHaveBeenCalled();
    expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
  });

  it('stores the username trimmed', async () => {
    await registerUser({ ...baseParams, username: '  testuser  ' }, mockAdapters);

    expect(mockAdapters.db.users.findByUsernameOrEmail).toHaveBeenCalledWith('testuser', baseParams.email);
    expect(mockAdapters.db.users.create).toHaveBeenCalledWith(expect.objectContaining({ username: 'testuser' }));
  });

  it('throws if invite code is invalid', async () => {
    mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(null);
    await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('Invalid invite code');
  });

  it('throws if invite code is already used', async () => {
    mockAdapters.db.registrationInvites.findByCode.mockResolvedValue({ ...mockInvite, used: new Date() });
    await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('Invite code already used');
  });

  it('throws if invite code has expired', async () => {
    const expiredInvite = {
      ...mockInvite,
      expiresAt: new Date(Date.now() - 60_000),
    };
    mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(expiredInvite);

    await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('Invite code has expired');
  });

  it('refuses an unlimited invite an admin set to used and creates no account', async () => {
    mockAdapters.db.registrationInvites.findByCode.mockResolvedValue({
      ...mockInvite,
      unlimitedUse: true,
      status: RegInviteStatusType.used,
      used: new Date(),
    });

    await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('This invite code has been disabled');
    expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    expect(mockAdapters.db.registrationInvites.update).not.toHaveBeenCalled();
  });

  it('allows reuse when invite is unlimited', async () => {
    const unlimitedInvite = {
      ...mockInvite,
      unlimitedUse: true,
      expiresAt: new Date(Date.now() + 60_000),
    };

    mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(unlimitedInvite);

    await registerUser(baseParams, mockAdapters);

    const reuseParams: RegisterUserParameters = {
      ...baseParams,
      username: 'secondUser',
      email: 'second@example.com',
    };

    mockAdapters.db.users.findByUsernameOrEmail
      .mockResolvedValueOnce(null) // for second run username/email check
      .mockResolvedValueOnce(null);

    await expect(registerUser(reuseParams, mockAdapters)).resolves.toBeDefined();

    expect(mockAdapters.db.registrationInvites.update).toHaveBeenCalledTimes(2);
    const updatedUnlimitedInvite = mockAdapters.db.registrationInvites.update.mock.calls.at(-1)?.[0];
    expect(updatedUnlimitedInvite).toStrictEqual({
      id: 'invite-1',
      usageHistory: [
        { userId: 'newUserId', usedAt: expect.any(Date) },
        { userId: 'newUserId', usedAt: expect.any(Date) },
      ],
    });
    expect(mockAdapters.db.registrationInvites.update.mock.calls.at(-1)?.[1]).toEqual({ unset: ['used', 'usedbyId'] });
    expect(mockAdapters.db.registrationInvites.reopenUnlessClosed).toHaveBeenCalledWith('invite-1');
    expect(updatedUnlimitedInvite?.usageHistory?.length).toBe(2);
  });

  it('applies default tags if present', async () => {
    await registerUser(baseParams, mockAdapters);
    const createdUser = mockAdapters.db.users.create.mock.calls[0][0];
    // The pending-free-credits tag is expected too; invite credits defer.
    expect(createdUser.tags).toEqual(['tag1', 'tag2', PENDING_FREE_CREDITS_TAG]);
  });

  it('marks invite as used and updates status', async () => {
    await registerUser(baseParams, mockAdapters);
    expect(mockAdapters.db.registrationInvites.update).toHaveBeenCalledTimes(1);
    const updatedInvite = mockAdapters.db.registrationInvites.update.mock.calls[0][0];
    expect(updatedInvite).toStrictEqual({
      id: 'invite-1',
      usageHistory: [{ userId: 'newUserId', usedAt: expect.any(Date) }],
      used: expect.any(Date),
      usedbyId: 'newUserId',
      status: RegInviteStatusType.used,
    });
    expect(updatedInvite.used).toBe(updatedInvite.usageHistory[0].usedAt);
    expect(mockAdapters.db.registrationInvites.update.mock.calls[0][1]).toBeUndefined();
  });

  // P0-B abuse gate: server-side enforcement, independent of the UI checkboxes.
  describe('AUP/ToS acceptance + age gate', () => {
    it('rejects creation when the accepted policy version is absent', async () => {
      const { acceptedPolicyVersion, ...missing } = baseParams;
      await expect(registerUser(missing as RegisterUserParameters, mockAdapters)).rejects.toThrow(BadRequestError);
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('rejects creation when the accepted policy version is not current', async () => {
      await expect(
        registerUser({ ...baseParams, acceptedPolicyVersion: 'stale-version' }, mockAdapters)
      ).rejects.toThrow(BadRequestError);
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('rejects creation when the 18+ attestation is not true', async () => {
      await expect(
        registerUser({ ...baseParams, ageAttestation: false as unknown as true }, mockAdapters)
      ).rejects.toThrow(BadRequestError);
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('persists the policy version, acceptance timestamp, and age flag on the new user', async () => {
      await registerUser(baseParams, mockAdapters);
      const createdUser = mockAdapters.db.users.create.mock.calls[0][0];
      expect(createdUser.aupAcceptedVersion).toBe(CURRENT_POLICY_VERSION);
      expect(createdUser.aupAcceptedAt).toBeInstanceOf(Date);
      expect(createdUser.ageAttestedAdult).toBe(true);
    });
  });

  // --- Open-registration master switch (backend gate + coverage) ---
  describe('open registration gate (no invite code)', () => {
    const noInviteParams: RegisterUserParameters = { ...baseParams, inviteCode: undefined };

    const setAllowOpenRegistration = (value: 'true' | 'false') => {
      mockAdapters.db.adminSettings.findBySettingName = vi.fn().mockImplementation((name: string) => {
        if (name === 'defaultTags') return Promise.resolve(mockSettings);
        if (name === 'allowOpenRegistration') return Promise.resolve({ settingValue: value });
        return Promise.resolve(null);
      });
    };

    it('throws when open registration is OFF and no invite code is supplied', async () => {
      setAllowOpenRegistration('false');
      await expect(registerUser(noInviteParams, mockAdapters)).rejects.toThrow(
        'An invite code is required to register'
      );
      expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
    });

    it('allows registration when open registration is ON, deferring free credits', async () => {
      setAllowOpenRegistration('true');
      const result = await registerUser(noInviteParams, mockAdapters);

      // User is created and tagged pending-free-credits; no credits granted at registration.
      const createdUser = mockAdapters.db.users.create.mock.calls[0][0];
      expect(createdUser.tags).toContain(PENDING_FREE_CREDITS_TAG);
      expect(mockAddCredits).not.toHaveBeenCalled();
      expect(result).toMatchObject({ email: noInviteParams.email });
    });

    it('snapshots staged grants only for new no-invite accounts when enabled', async () => {
      setAllowOpenRegistration('true');
      const readSetting = mockAdapters.db.adminSettings.findBySettingName.getMockImplementation();
      mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => {
        const values: Record<string, string> = {
          signupGrantInitialCredits: '12',
          signupGrantDripCap: '28',
        };
        return name in values ? { settingValue: values[name] } : readSetting(name);
      });
      const result = await registerUser(noInviteParams, mockAdapters);
      expect(result.signupGrant).toEqual({
        stage: 'pending_email',
        signupCredits: 12,
        unlockCredits: 28,
        creditsReleased: 0,
        nextCondition: 'email_verification',
      });
      mockInvite.startingCredits = 10;
      const invited = await registerUser(baseParams, mockAdapters);
      expect(invited.signupGrant).toBeUndefined();
    });

    it('gives a drip cap of 0 the flat grant amount with nothing locked', async () => {
      setAllowOpenRegistration('true');
      const readSetting = mockAdapters.db.adminSettings.findBySettingName.getMockImplementation();
      mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => {
        const values: Record<string, string> = {
          signupGrantInitialCredits: '500',
          signupGrantDailyCredits: '0',
          signupGrantDripCap: '0',
        };
        return name in values ? { settingValue: values[name] } : readSetting(name);
      });
      const result = await registerUser(noInviteParams, mockAdapters);
      expect(result.signupGrant).toMatchObject({ signupCredits: 500, unlockCredits: 0, creditsReleased: 0 });
    });

    it('snapshots the schedule keys into the enrolled grant', async () => {
      setAllowOpenRegistration('true');
      const readSetting = mockAdapters.db.adminSettings.findBySettingName.getMockImplementation();
      mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => {
        const values: Record<string, string> = {
          signupGrantInitialCredits: '0',
          signupGrantDripCap: '40',
        };
        return name in values ? { settingValue: values[name] } : readSetting(name);
      });
      const result = await registerUser(noInviteParams, mockAdapters);
      expect(result.signupGrant).toMatchObject({ signupCredits: 0, unlockCredits: 40, creditsReleased: 0 });
    });

    describe('invite-code grants under the staged signup grant', () => {
      const enableStaging = () => {
        const readSetting = mockAdapters.db.adminSettings.findBySettingName.getMockImplementation();
        mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => {
          const values: Record<string, string> = {
            signupGrantInitialCredits: '4',
            signupGrantDripCap: '9000',
            ReferralCreditsAmount: '5000',
          };
          return name in values ? { settingValue: values[name] } : readSetting(name);
        });
      };
      const created = () => mockAdapters.db.users.create.mock.calls[0][0];
      const referralInvite = (extra: object = {}) => ({
        ...mockInvite,
        email: baseParams.email,
        source: RegInviteSource.referral,
        ...extra,
      });

      it('enrolls the default grant for a referral, ignoring a stored ReferralCreditsAmount', async () => {
        enableStaging();
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite());
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toMatchObject({ signupCredits: 4, unlockCredits: 9000, creditsReleased: 0 });
        expect(created().pendingCreditGrant).toBeNull();
        expect(created().tags).toContain(PENDING_FREE_CREDITS_TAG);
      });

      it("enrolls the default grant for a referral, ignoring the invite's own startingCredits", async () => {
        enableStaging();
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite({ startingCredits: 750 }));
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toMatchObject({ signupCredits: 4, unlockCredits: 9000, creditsReleased: 0 });
        expect(created().pendingCreditGrant).toBeNull();
      });

      it("enrolls the default grant for a referral with a matching subscriber row, keeping the subscriber's storage", async () => {
        enableStaging();
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite());
        mockAdapters.db.subscribers = {
          findByEmail: vi
            .fn()
            .mockResolvedValue({ inviteCode: baseParams.inviteCode, startingCredits: 20000, startingStorage: 5000 }),
        };
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toMatchObject({ signupCredits: 4, unlockCredits: 9000, creditsReleased: 0 });
        expect(created().pendingCreditGrant).toBeNull();
        expect(created().storageLimitOverride).toBe(5000);
      });

      it('gives a referral invitee the same grant as an open signup', async () => {
        enableStaging();
        const readSetting = mockAdapters.db.adminSettings.findBySettingName.getMockImplementation();
        mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) =>
          name === 'allowOpenRegistration' ? { settingValue: 'true' } : readSetting(name)
        );
        const open = await registerUser(noInviteParams, mockAdapters);
        mockAdapters.db.users.findByUsernameOrEmail.mockResolvedValue(null);
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite({ startingCredits: 750 }));
        const referred = await registerUser(baseParams, mockAdapters);
        const amounts = (grant: { signupCredits: number; unlockCredits: number }) => ({
          signupCredits: grant.signupCredits,
          unlockCredits: grant.unlockCredits,
        });
        expect(amounts(referred.signupGrant!)).toEqual(amounts(open.signupGrant!));
        expect(open.signupGrant).toMatchObject({ signupCredits: 4, unlockCredits: 9000 });
      });

      it('keeps the flat grant for an admin code that sizes its credits', async () => {
        enableStaging();
        mockInvite.startingCredits = 10;
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toBeUndefined();
        expect(created().pendingCreditGrant).toBe(10);
      });

      it('enrolls the default grant, not a flat ReferralCreditsAmount, for an admin code with no amount', async () => {
        enableStaging();
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toMatchObject({ signupCredits: 4, creditsReleased: 0 });
        expect(created().pendingCreditGrant).toBeNull();
        expect(created().tags).toContain(PENDING_FREE_CREDITS_TAG);
      });

      it('keeps the flat grant for an unlimited code that sizes its credits', async () => {
        enableStaging();
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(
          referralInvite({ unlimitedUse: true, startingCredits: 10 })
        );
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toBeUndefined();
        expect(created().pendingCreditGrant).toBe(10);
      });

      it('enrolls the default grant for an unlimited code with no amount', async () => {
        enableStaging();
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite({ unlimitedUse: true }));
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toMatchObject({ signupCredits: 4 });
        expect(created().pendingCreditGrant).toBeNull();
      });

      it('enrolls the default grant for a no-credit referral with open registration off, like a no-amount admin code', async () => {
        enableStaging();
        const readSetting = mockAdapters.db.adminSettings.findBySettingName.getMockImplementation();
        mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => {
          if (name === 'allowOpenRegistration') return { settingValue: false };
          return readSetting(name);
        });
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite({ startingCredits: 0 }));
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toMatchObject({ signupCredits: 4 });
        expect(created().pendingCreditGrant).toBeNull();
        expect(created().tags).toContain(PENDING_FREE_CREDITS_TAG);
        expect(created().referredByUserId).toBe('inviterId');
        expect(created().signupInvite).toEqual({ source: 'referral', inviteId: 'invite-1', at: expect.any(Date) });
      });

      it('enrolls the default grant for a no-credit referral where an uninvited signup would get it', async () => {
        enableStaging();
        const readSetting = mockAdapters.db.adminSettings.findBySettingName.getMockImplementation();
        mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => {
          if (name === 'allowOpenRegistration') return { settingValue: true };
          return readSetting(name);
        });
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite({ startingCredits: 0 }));
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toMatchObject({ signupCredits: 4 });
        expect(created().tags).toContain(PENDING_FREE_CREDITS_TAG);
        expect(created().signupInvite).toMatchObject({ source: 'referral' });
      });

      it('rejects the code and creates no account when a concurrent signup claimed it first', async () => {
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite());
        mockAdapters.db.registrationInvites.claimUnused.mockResolvedValue(false);
        await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('Invite code already used');
        expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
      });

      it('reopens the claimed code when the account create fails', async () => {
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite());
        mockAdapters.db.users.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 11000 }));
        await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('Email already in use');
        const [id, usedAt] = mockAdapters.db.registrationInvites.claimUnused.mock.calls[0];
        expect(mockAdapters.db.registrationInvites.releaseClaim).toHaveBeenCalledWith(id, usedAt, expect.any(String));
      });

      it('reports a failed claim release and preserves the account creation failure', async () => {
        const createError = new Error('account create failed');
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite());
        mockAdapters.db.users.create.mockRejectedValue(createError);
        mockAdapters.db.registrationInvites.releaseClaim.mockRejectedValue(new Error('claim release failed'));

        await expect(registerUser(baseParams, mockAdapters)).rejects.toBe(createError);

        expect(mockAdapters.logger.warn).toHaveBeenCalledWith(
          'Registration invite claim release failed; the code may remain claimed'
        );
        expect(mockAdapters.db.registrationInvites.update).not.toHaveBeenCalled();
      });

      it("leaves the claim to the caller's transaction rollback when the account create fails inside it", async () => {
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite());
        mockAdapters.db.users.create.mockRejectedValue(new Error('account create failed'));
        vi.mocked(callerTransactionSession).mockReturnValueOnce({} as ReturnType<typeof callerTransactionSession>);

        await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('account create failed');

        expect(mockAdapters.db.registrationInvites.releaseClaim).not.toHaveBeenCalled();
        expect(mockAdapters.logger.warn).not.toHaveBeenCalledWith(
          'Registration invite claim release failed; the code may remain claimed'
        );
      });

      it('does not record a signup invite for an admin code or an unlimited referral code', async () => {
        await registerUser(baseParams, mockAdapters);
        expect(created().signupInvite).toBeUndefined();
        mockAdapters.db.users.create.mockClear();
        mockAdapters.db.users.findByUsernameOrEmail.mockResolvedValue(null);
        // The first signup redeemed mockInvite in place (status used), so reopen the copy.
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(
          referralInvite({ unlimitedUse: true, status: RegInviteStatusType.open })
        );
        await registerUser(baseParams, mockAdapters);
        expect(created().signupInvite).toBeUndefined();
      });

      it('enrolls the default grant for a referral under a drip cap of 0', async () => {
        const readSetting = mockAdapters.db.adminSettings.findBySettingName.getMockImplementation();
        mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => {
          const values: Record<string, string> = {
            signupGrantInitialCredits: '4',
            signupGrantDailyCredits: '0',
            signupGrantDripCap: '0',
            ReferralCreditsAmount: '5000',
          };
          return name in values ? { settingValue: values[name] } : readSetting(name);
        });
        mockAdapters.db.registrationInvites.findByCode.mockResolvedValue(referralInvite());
        await registerUser(baseParams, mockAdapters);
        expect(created().signupGrant).toMatchObject({ signupCredits: 4, unlockCredits: 0, creditsReleased: 0 });
      });
    });

    it('allows registration when invite check is skipped (OTC \u2014 email already proven)', async () => {
      setAllowOpenRegistration('false');
      const result = await registerUser(noInviteParams, { ...mockAdapters, skipInviteCheck: true });
      expect(result).toMatchObject({ email: noInviteParams.email });
      expect(mockAdapters.db.users.create).toHaveBeenCalled();
    });
  });

  // --- P2-4: concurrent-registration E11000 -> clean error ---
  it('surfaces a clean error when create hits the unique-email index (E11000)', async () => {
    mockAdapters.db.users.create = vi.fn().mockRejectedValue({ code: 11000 });
    await expect(registerUser(baseParams, mockAdapters)).rejects.toThrow('Email already in use');
  });
});

// --- registerViaOTC finalizes verification + deferred credit grant ---
describe('registerViaOTC', () => {
  let mockAdapters: any;
  let mockAddCredits: any;

  beforeEach(() => {
    vi.resetAllMocks();
    mockAddCredits = vi.fn(async ({ credits }: { credits: number }) => ({
      creditHolder: { id: 'newUserId', currentCredits: 100 },
      creditTransactionId: 'tx-1',
      creditsAdded: credits,
    }));
    vi.spyOn(creditService, 'addCreditsWithLedgerRow').mockImplementation(mockAddCredits);

    mockAdapters = {
      db: {
        users: {
          findByUsernameOrEmail: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockImplementation(async (user: any) => ({ ...user, id: 'newUserId' })),
          update: vi.fn().mockImplementation(async (user: any) => user),
          claimFreeCreditGrant: vi.fn().mockResolvedValue(true),
          findById: vi.fn().mockResolvedValue(null),
        },
        adminSettings: {
          findBySettingName: vi.fn().mockImplementation((name: string) => {
            if (name === 'defaultTags') return Promise.resolve({ settingValue: '' });
            if (name === 'allowOpenRegistration') return Promise.resolve({ settingValue: 'true' });
            if (name === 'signupGrantInitialCredits') return Promise.resolve({ settingValue: '100' });
            return Promise.resolve(null);
          }),
        },
        registrationInvites: {
          findByCode: vi.fn().mockResolvedValue(null),
          update: vi.fn(),
          claimUnused: vi.fn().mockResolvedValue(true),
          releaseClaim: vi.fn(),
          reopenUnlessClosed: vi.fn(),
        },
        creditTransactions: {
          createTransaction: vi.fn().mockResolvedValue({ id: 'transactionId', type: 'generic_add' }),
          findOne: vi.fn().mockResolvedValue(null),
        },
      },
      logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    };
  });

  const otcParams: RegisterUserParameters = {
    username: 'otcuser',
    email: 'otc@example.com',
    name: 'OTC User',
    inviteCode: undefined,
    password: '',
    // P0-B abuse gate: the OTC register form collects acceptance before the code is
    // sent, so registerViaOTC receives these and the account is gated at creation like every path.
    acceptedPolicyVersion: CURRENT_POLICY_VERSION,
    ageAttestation: true,
  };

  it('grants deferred free credits, verifies email, and drops the pending tag', async () => {
    const result = await registerViaOTC(otcParams, mockAdapters);

    // Deferred credits granted with an idempotent, user-keyed transactionId.
    expect(mockAddCredits).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: 'newUserId',
        credits: 100,
        transactionId: 'verify-grant:newUserId',
      }),
      expect.anything()
    );

    // Email marked verified; pending tag dropped; Customer tag added.
    expect(result.emailVerified).toBe(true);
    expect(result.emailVerifiedAt).toBeInstanceOf(Date);
    expect(result.tags).toContain('Customer');
    expect(result.tags).not.toContain(PENDING_FREE_CREDITS_TAG);
    // Exact partial: currentCredits was already $inc-ed by addCredits and must not be rewritten.
    expect(mockAdapters.db.users.update).toHaveBeenCalledWith({
      id: 'newUserId',
      emailVerified: true,
      emailVerifiedAt: expect.any(Date),
      tags: ['Customer'],
      pendingCreditGrant: null,
    });
  });

  it('leaves the credits pending when the caller defers the release until its transaction commits', async () => {
    const result = await registerViaOTC(otcParams, { ...mockAdapters, deferFreeCreditRelease: true });

    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(result.emailVerified).toBe(true);
    expect(result.tags).toEqual(expect.arrayContaining(['Customer', PENDING_FREE_CREDITS_TAG]));
    expect(mockAdapters.db.users.update).toHaveBeenLastCalledWith({
      id: 'newUserId',
      emailVerified: true,
      emailVerifiedAt: expect.any(Date),
      tags: expect.arrayContaining(['Customer', PENDING_FREE_CREDITS_TAG]),
      pendingCreditGrant: null,
    });
  });

  it('registers an alias of an already-granted inbox but grants it nothing', async () => {
    mockAdapters.db.users.claimFreeCreditGrant.mockResolvedValue(false);

    const result = await registerViaOTC(otcParams, mockAdapters);

    expect(mockAdapters.db.users.claimFreeCreditGrant).toHaveBeenCalledWith('newUserId');
    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(result.emailVerified).toBe(true);
    // The pending tag is released, so the refused grant is not retried on every login.
    expect(result.tags).not.toContain(PENDING_FREE_CREDITS_TAG);
  });

  it('grants the default credits for an admitted no-invite signup while open registration is off', async () => {
    mockAdapters.db.adminSettings.findBySettingName.mockImplementation(async (name: string) => {
      if (name === 'allowOpenRegistration') return { settingValue: false };
      if (name === 'signupGrantInitialCredits') return { settingValue: '100' };
      return null;
    });

    const result = await registerViaOTC(otcParams, { ...mockAdapters, skipInviteCheck: true });

    expect(mockAddCredits).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'newUserId', credits: 100, transactionId: 'verify-grant:newUserId' }),
      expect.anything()
    );
    expect(result).toMatchObject({ emailVerified: true, currentCredits: 100 });
    expect(result.tags).not.toContain(PENDING_FREE_CREDITS_TAG);
    expect(mockAdapters.db.registrationInvites.findByCode).not.toHaveBeenCalled();
  });

  it('tags a created account that came back without tags', async () => {
    mockAdapters.db.users.create.mockImplementation(async (user: Record<string, unknown>) => ({
      ...user,
      id: 'newUserId',
      tags: null,
    }));
    mockAdapters.db.creditTransactions = undefined;
    const result = await registerViaOTC(otcParams, mockAdapters);
    expect(result.tags).toEqual(['Customer']);
  });

  it('keeps the tags when a released grant patches none', async () => {
    releaseOverride.result = { released: true, creditsGranted: 0, currentCredits: null, patch: {} };
    try {
      const result = await registerViaOTC(otcParams, mockAdapters);
      expect(result.tags).toEqual(expect.arrayContaining(['Customer']));
      expect(result.pendingCreditGrant).toBeNull();
    } finally {
      releaseOverride.result = null;
    }
  });

  it('keeps the pending tag (still verifies) when the credit grant throws', async () => {
    mockAddCredits.mockRejectedValueOnce(new Error('credit service down'));
    const result = await registerViaOTC(otcParams, mockAdapters);

    // Grant failed - tag stays as a retry breadcrumb, but the user is still verified/let in.
    expect(result.emailVerified).toBe(true);
    expect(result.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(mockAdapters.logger.error).toHaveBeenCalled();
  });

  it('defers the grant when the signup domain is held, through db.signupProtection', async () => {
    const persisted: Record<string, unknown> = { id: 'newUserId', email: otcParams.email };
    mockAdapters.db.users.update = vi.fn().mockImplementation(async (patch: object) => Object.assign(persisted, patch));
    mockAdapters.db.users.findById = vi.fn().mockImplementation(async () => ({ ...persisted }));
    mockAdapters.db.users.addTagsToUser = vi.fn();
    mockAdapters.db.adminSettings.findBySettingNames = vi.fn().mockResolvedValue([]);
    mockAdapters.db.signupProtection = {
      repository: {
        findReview: vi.fn().mockResolvedValue({ domain: 'example.com', status: 'held_pending_review' }),
        isOrganizationDomain: vi.fn().mockResolvedValue(false),
      },
    };
    const result = await registerViaOTC(otcParams, mockAdapters);

    expect(mockAddCredits).not.toHaveBeenCalled();
    expect(result.emailVerified).toBe(true);
    expect(result.tags).toContain(PENDING_FREE_CREDITS_TAG);
  });

  // P0-B abuse gate: OTC is now the primary new-signup surface (the password
  // register endpoint was removed). Prove the creation-time gate fires on this path too - the
  // route mocks registerViaOTC, so this service-level test is where the enforcement is verified.
  it('rejects OTC creation when the versioned acceptance is absent', async () => {
    const { acceptedPolicyVersion, ...missing } = otcParams;
    await expect(registerViaOTC(missing as RegisterUserParameters, mockAdapters)).rejects.toThrow(BadRequestError);
    expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
  });

  it('rejects OTC creation when the 18+ attestation is not true', async () => {
    await expect(
      registerViaOTC({ ...otcParams, ageAttestation: false as unknown as true }, mockAdapters)
    ).rejects.toThrow(BadRequestError);
    expect(mockAdapters.db.users.create).not.toHaveBeenCalled();
  });

  // --- invite-resolved pending grant is released immediately (OTC proved the email) ---
  it('grants the invite-resolved pending amount and clears the field', async () => {
    mockAdapters.db.registrationInvites.findByCode = vi.fn().mockResolvedValue({
      code: 'INVITE500',
      email: 'otc@example.com',
      startingCredits: 500,
      status: RegInviteStatusType.open,
      usageHistory: [],
    });

    const result = await registerViaOTC({ ...otcParams, inviteCode: 'INVITE500' }, mockAdapters);

    expect(mockAddCredits).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: 'newUserId',
        credits: 500,
        transactionId: 'verify-grant:newUserId',
      }),
      expect.anything()
    );
    expect(result.emailVerified).toBe(true);
    expect(result.tags).not.toContain(PENDING_FREE_CREDITS_TAG);
    // The pending amount must be cleared so it can never be re-granted.
    expect(mockAdapters.db.users.update).toHaveBeenCalledWith({
      id: 'newUserId',
      emailVerified: true,
      emailVerifiedAt: expect.any(Date),
      tags: ['Customer'],
      pendingCreditGrant: null,
    });
  });
  describe('OAuth source tag', () => {
    const activeClient = { clientId: 'b4m_acme_app_0a1b2c3d', isActive: true };
    const taggedUpdate = () =>
      mockAdapters.db.users.update.mock.calls.map((call: [{ tags?: string[] }]) => call[0]).find(u => u.tags);
    const sourceTagsOf = () => (taggedUpdate().tags as string[]).filter(t => t.startsWith('source:'));
    const createdSignupClientId = () => mockAdapters.db.users.create.mock.calls[0][0].signupClientId;

    it('stamps source:<slug> for an active client and keeps it through the OTC tag rewrite', async () => {
      mockAdapters.db.oauthClients = { findByClientId: vi.fn().mockResolvedValue(activeClient) };
      await registerViaOTC({ ...otcParams, sourceClientId: activeClient.clientId }, mockAdapters);
      expect(mockAdapters.db.oauthClients.findByClientId).toHaveBeenCalledWith(activeClient.clientId);
      expect(sourceTagsOf()).toEqual(['source:acme_app']);
      expect(taggedUpdate().tags).toContain('Customer');
      expect(createdSignupClientId()).toBe(activeClient.clientId);
    });

    it('records the stored client id, not the requested one', async () => {
      mockAdapters.db.oauthClients = { findByClientId: vi.fn().mockResolvedValue(activeClient) };
      await registerViaOTC({ ...otcParams, sourceClientId: 'b4m_spoofed_0a1b2c3d' }, mockAdapters);
      expect(createdSignupClientId()).toBe(activeClient.clientId);
    });

    it('stamps nothing for an inactive client', async () => {
      mockAdapters.db.oauthClients = {
        findByClientId: vi.fn().mockResolvedValue({ ...activeClient, isActive: false }),
      };
      await registerViaOTC({ ...otcParams, sourceClientId: activeClient.clientId }, mockAdapters);
      expect(sourceTagsOf()).toEqual([]);
      expect(createdSignupClientId()).toBeUndefined();
    });

    it('stamps nothing for an unknown client', async () => {
      mockAdapters.db.oauthClients = { findByClientId: vi.fn().mockResolvedValue(null) };
      await registerViaOTC({ ...otcParams, sourceClientId: 'b4m_nope_0a1b2c3d' }, mockAdapters);
      expect(sourceTagsOf()).toEqual([]);
      expect(createdSignupClientId()).toBeUndefined();
    });

    it('skips the lookup when no client id is supplied', async () => {
      mockAdapters.db.oauthClients = { findByClientId: vi.fn().mockResolvedValue(activeClient) };
      await registerViaOTC(otcParams, mockAdapters);
      expect(mockAdapters.db.oauthClients.findByClientId).not.toHaveBeenCalled();
      expect(sourceTagsOf()).toEqual([]);
      expect(createdSignupClientId()).toBeUndefined();
    });

    it('stamps nothing when the caller passes no client lookup', async () => {
      await registerViaOTC({ ...otcParams, sourceClientId: activeClient.clientId }, mockAdapters);
      expect(sourceTagsOf()).toEqual([]);
    });

    it('still creates the user when the client lookup throws', async () => {
      mockAdapters.db.oauthClients = { findByClientId: vi.fn().mockRejectedValue(new Error('db down')) };
      const result = await registerViaOTC({ ...otcParams, sourceClientId: activeClient.clientId }, mockAdapters);
      expect(result).toBeDefined();
      expect(mockAdapters.db.users.create).toHaveBeenCalledTimes(1);
      expect(sourceTagsOf()).toEqual([]);
      expect(createdSignupClientId()).toBeUndefined();
      expect(mockAdapters.logger.warn).toHaveBeenCalledWith(expect.stringContaining(activeClient.clientId));
    });
  });
});
