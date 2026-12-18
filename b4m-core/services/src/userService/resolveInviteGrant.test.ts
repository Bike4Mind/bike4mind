import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GRANT_PACKAGE_INBOX_CLAIMED_MESSAGE, grantPackageRefusalMessage, RegInviteSource } from '@bike4mind/common';
import { resolveInviteGrant, type InviteGrantAdapters } from './resolveInviteGrant';

const logger = { info: vi.fn(), warn: vi.fn() };
const findById = vi.fn();
const isInboxClaimed = vi.fn();
const findByEmail = vi.fn();

const adapters = (extra: Partial<InviteGrantAdapters> = {}): InviteGrantAdapters => ({
  grantPackages: { findById, isInboxClaimed },
  subscribers: { findByEmail },
  logger,
  ...extra,
});

const resolved = (invite: Record<string, unknown> = {}, isReferral = false) =>
  ({ invite: { id: 'inv-1', email: 'ivy@example.com', ...invite }, isUnlimited: false, isReferral }) as never;

const pkg = (extra: Record<string, unknown> = {}) => ({
  id: 'pkg-1',
  credits: 250,
  storageMb: 2000,
  tags: ['partner'],
  active: true,
  ...extra,
});

describe('resolveInviteGrant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findById.mockResolvedValue(null);
    isInboxClaimed.mockResolvedValue(false);
    findByEmail.mockResolvedValue(null);
  });

  it('sizes nothing for an invite with no amounts, which takes the default grant', async () => {
    const grant = await resolveInviteGrant(resolved({ tags: ['a'] }), 'CODE', 'Ivy@Example.com', adapters());

    expect(grant).toMatchObject({
      refusal: null,
      tags: ['a'],
      grantPackage: null,
      freeCredits: 0,
      explicitAmount: false,
      storageLimitOverride: null,
      takesDefaultGrant: true,
      pendingCreditGrant: null,
      pendingFreeCredits: true,
    });
  });

  it('lets a non-legacy package win over subscriber and invite amounts, even at 0 credits', async () => {
    findByEmail.mockResolvedValue({ inviteCode: 'CODE', startingCredits: 400, startingStorage: 3000 });
    findById.mockResolvedValue(pkg({ credits: 0, storageMb: null }));

    const grant = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1', startingCredits: 99 }),
      'CODE',
      'ivy@example.com',
      adapters()
    );

    expect(grant).toMatchObject({
      packageGrantsCredits: true,
      freeCredits: 0,
      pendingCreditGrant: 0,
      takesDefaultGrant: false,
      pendingFreeCredits: false,
      storageLimitOverride: 3000,
      tags: ['partner'],
      packageTags: ['partner'],
    });
  });

  it('uses the package storage and merges invite and package tags', async () => {
    findById.mockResolvedValue(pkg());

    const grant = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1', tags: ['cohort', 'partner'] }),
      'CODE',
      'ivy@example.com',
      adapters()
    );

    expect(grant.storageLimitOverride).toBe(2000);
    expect(grant.tags).toEqual(['cohort', 'partner']);
    expect(grant.pendingCreditGrant).toBe(250);
  });

  it('adds the package entitlement keys to the tags and to the package-only tags', async () => {
    findById.mockResolvedValue(pkg({ entitlements: ['partner:pro'] }));

    const grant = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1', tags: ['cohort'] }),
      'CODE',
      'ivy@example.com',
      adapters()
    );

    expect(grant.tags).toEqual(['cohort', 'partner', 'partner:pro']);
    expect(grant.packageTags).toEqual(['partner', 'partner:pro']);
  });

  it('returns the invite landing over the package landing, and the package landing alone otherwise', async () => {
    findById.mockResolvedValue(pkg({ landingPath: '/from/package' }));

    const both = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1', landingPath: '/from/invite' }),
      'CODE',
      'ivy@example.com',
      adapters()
    );
    const packageOnly = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1' }),
      'CODE',
      'ivy@example.com',
      adapters()
    );
    const neither = await resolveInviteGrant(resolved(), 'CODE', 'ivy@example.com', adapters());

    expect(both.landingPath).toBe('/from/invite');
    expect(packageOnly.landingPath).toBe('/from/package');
    expect(neither.landingPath).toBeNull();
  });

  it('drops a stored landing that fails validation and falls through to the next source', async () => {
    findById.mockResolvedValue(pkg({ landingPath: '/from/package' }));

    const grant = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1', landingPath: '//evil.example' }),
      'CODE',
      'ivy@example.com',
      adapters()
    );

    expect(grant.landingPath).toBe('/from/package');
  });

  it('lets a subscriber amount win over the invite amount', async () => {
    findByEmail.mockResolvedValue({ inviteCode: 'CODE', startingCredits: 400 });

    const grant = await resolveInviteGrant(resolved({ startingCredits: 99 }), 'CODE', 'ivy@example.com', adapters());

    expect(grant).toMatchObject({ freeCredits: 400, explicitAmount: true, pendingCreditGrant: 400 });
    expect(grant.takesDefaultGrant).toBe(false);
  });

  it('ignores a subscriber row for another code and survives a failed subscriber read', async () => {
    findByEmail.mockResolvedValueOnce({ inviteCode: 'OTHER', startingCredits: 400 });
    expect((await resolveInviteGrant(resolved(), 'CODE', 'ivy@example.com', adapters())).freeCredits).toBe(0);

    findByEmail.mockRejectedValueOnce(new Error('down'));
    const grant = await resolveInviteGrant(resolved({ startingCredits: 99 }), 'CODE', 'ivy@example.com', adapters());

    expect(grant.freeCredits).toBe(99);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('sizes a legacy package from its own amounts and keeps the subscriber ahead of it', async () => {
    findById.mockResolvedValue(pkg({ legacy: true, credits: 300, storageMb: 1500 }));

    const own = await resolveInviteGrant(resolved({ grantPackageId: 'pkg-1' }), 'CODE', 'ivy@example.com', adapters());
    expect(own).toMatchObject({ packageGrantsCredits: false, freeCredits: 300, storageLimitOverride: 1500 });
    expect(isInboxClaimed).not.toHaveBeenCalled();

    findByEmail.mockResolvedValue({ inviteCode: 'CODE', startingCredits: 400 });
    const sub = await resolveInviteGrant(resolved({ grantPackageId: 'pkg-1' }), 'CODE', 'ivy@example.com', adapters());
    expect(sub.freeCredits).toBe(400);
  });

  it('sizes a legacy package of 0 credits as the default grant', async () => {
    findById.mockResolvedValue(pkg({ legacy: true, credits: 0, storageMb: 0 }));

    const grant = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1' }),
      'CODE',
      'ivy@example.com',
      adapters()
    );

    expect(grant).toMatchObject({ takesDefaultGrant: true, pendingCreditGrant: null, explicitAmount: false });
  });

  it('applies the package of a delegated invite, which is not a referral', async () => {
    findById.mockResolvedValue(pkg());

    const grant = await resolveInviteGrant(
      resolved({ source: RegInviteSource.delegated, grantPackageId: 'pkg-1' }),
      'CODE',
      'ivy@example.com',
      adapters()
    );

    expect(grant.refusal).toBeNull();
    expect(grant.grantPackage).toMatchObject({ id: 'pkg-1' });
    expect(grant.tags).toContain('partner');
    expect(grant.takesDefaultGrant).toBe(false);
  });

  it('gives a referral no credits and ignores its package, but keeps the subscriber storage', async () => {
    findByEmail.mockResolvedValue({ inviteCode: 'CODE', startingCredits: 400, startingStorage: 3000 });

    const grant = await resolveInviteGrant(
      resolved({ source: RegInviteSource.referral, grantPackageId: 'pkg-1', startingCredits: 99 }, true),
      'CODE',
      'ivy@example.com',
      adapters()
    );

    expect(findById).not.toHaveBeenCalled();
    expect(grant).toMatchObject({
      grantPackage: null,
      freeCredits: 0,
      takesDefaultGrant: true,
      storageLimitOverride: 3000,
      pendingCreditGrant: null,
    });
  });

  it.each([
    ['is missing', null, 'Invalid invite code'],
    ['is inactive', pkg({ active: false }), grantPackageRefusalMessage('inactive')],
    ['has expired', pkg({ expiresAt: new Date(Date.now() - 1000) }), grantPackageRefusalMessage('expired')],
  ])('refuses an invite whose package %s', async (_label, found, message) => {
    findById.mockResolvedValue(found);

    const grant = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1' }),
      'CODE',
      'ivy@example.com',
      adapters()
    );

    expect(grant.refusal).toBe(message);
    expect(grant.grantPackage).toBeNull();
  });

  it('refuses a package invite when no package repository is supplied', async () => {
    const grant = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1' }),
      'CODE',
      'ivy@example.com',
      adapters({ grantPackages: undefined })
    );

    expect(grant.refusal).toBe('Invalid invite code');
  });

  it('refuses an alias of an inbox that already claimed a grant, checking the canonical address', async () => {
    findById.mockResolvedValue(pkg());
    isInboxClaimed.mockResolvedValue(true);

    const grant = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1' }),
      'CODE',
      'Ivy.Smith+x@Gmail.com',
      adapters()
    );

    expect(grant.refusal).toBe(GRANT_PACKAGE_INBOX_CLAIMED_MESSAGE);
    expect(isInboxClaimed).toHaveBeenCalledWith('ivysmith@gmail.com');
  });

  it('does not run the inbox check for a package of 0 credits', async () => {
    findById.mockResolvedValue(pkg({ credits: 0 }));

    const grant = await resolveInviteGrant(
      resolved({ grantPackageId: 'pkg-1' }),
      'CODE',
      'ivy@example.com',
      adapters()
    );

    expect(grant.refusal).toBeNull();
    expect(isInboxClaimed).not.toHaveBeenCalled();
  });
});
