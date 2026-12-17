import { describe, expect, it } from 'vitest';
import {
  createGrantPackageSchema,
  grantPackageInviterCapConflict,
  grantPackageCapsConflict,
  grantPackageExposure,
  grantPackageRefusalMessage,
  grantPackageUserTags,
  isGrantPackageExpired,
  requiresGrantReason,
  signupDomainGrantRefusalNotice,
  updateGrantPackageSchema,
  updateRequiresGrantReason,
} from './grantPackage';

const policy = { singleGrantCredits: 50_000, dailyTotalCredits: 200_000 };
const base = { name: 'Launch', credits: 100, totalCap: 1, dailyCap: null };

describe('requiresGrantReason', () => {
  it('does not require a reason for a small capped package', () => {
    expect(requiresGrantReason({ credits: 100, totalCap: 1 }, policy)).toBe(false);
  });

  it('requires a reason when one signup exceeds the single-grant threshold', () => {
    expect(requiresGrantReason({ credits: 50_001, totalCap: 1 }, policy)).toBe(true);
    expect(requiresGrantReason({ credits: 50_000, totalCap: 1 }, policy)).toBe(false);
  });

  it('requires a reason when the capped run can exceed the daily threshold', () => {
    expect(requiresGrantReason({ credits: 1_000, totalCap: 201 }, policy)).toBe(true);
    expect(requiresGrantReason({ credits: 1_000, totalCap: 200 }, policy)).toBe(false);
  });

  it('treats an uncapped package with credits as unbounded, and a zero-credit one as harmless', () => {
    expect(requiresGrantReason({ credits: 1, totalCap: null }, policy)).toBe(true);
    expect(requiresGrantReason({ credits: 0, totalCap: null }, policy)).toBe(false);
    expect(grantPackageExposure({ credits: 0, totalCap: null })).toBe(0);
  });
});

describe('updateRequiresGrantReason', () => {
  const large = { credits: 1_000, totalCap: 500, active: true };

  it('requires a reason when an edit removes the cap of a live package', () => {
    expect(
      updateRequiresGrantReason(
        { credits: 100, totalCap: 1, active: true },
        { credits: 100, totalCap: null, active: true },
        policy
      )
    ).toBe(true);
  });

  it('does not require a reason to shrink or deactivate a large package', () => {
    expect(updateRequiresGrantReason(large, { ...large, totalCap: 400 }, policy)).toBe(false);
    expect(updateRequiresGrantReason(large, { ...large, active: false }, policy)).toBe(false);
  });

  it('requires a reason to reactivate a large package', () => {
    expect(updateRequiresGrantReason({ ...large, active: false }, large, policy)).toBe(true);
  });

  it('treats extending an expired large package as reactivation, and expiring one as shrinking', () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const past = new Date('2026-05-01T00:00:00Z');
    const future = new Date('2026-07-01T00:00:00Z');
    expect(updateRequiresGrantReason({ ...large, expiresAt: past }, { ...large, expiresAt: future }, policy, now)).toBe(
      true
    );
    expect(updateRequiresGrantReason({ ...large, expiresAt: past }, { ...large, expiresAt: null }, policy, now)).toBe(
      true
    );
    expect(updateRequiresGrantReason(large, { ...large, expiresAt: past }, policy, now)).toBe(false);
  });
});

describe('isGrantPackageExpired', () => {
  const now = new Date('2026-06-01T12:00:00Z');

  it('never expires a package without an expiry', () => {
    expect(isGrantPackageExpired({}, now)).toBe(false);
    expect(isGrantPackageExpired({ expiresAt: null }, now)).toBe(false);
  });

  it('expires at the exact instant, and reads ISO strings from the API', () => {
    expect(isGrantPackageExpired({ expiresAt: new Date('2026-06-01T12:00:00.001Z') }, now)).toBe(false);
    expect(isGrantPackageExpired({ expiresAt: new Date('2026-06-01T12:00:00Z') }, now)).toBe(true);
    expect(isGrantPackageExpired({ expiresAt: '2026-05-31T23:59:59.999Z' }, now)).toBe(true);
  });

  it('has refusal copy for both the invite-code and domain paths', () => {
    expect(grantPackageRefusalMessage('expired')).toBe('This invite code has expired');
    expect(signupDomainGrantRefusalNotice('expired')).toMatch(/expired/);
  });
});

describe('admin package schemas', () => {
  it.each([0, -1, 1.5, '3', ''])('rejects cap %j', cap => {
    expect(createGrantPackageSchema.safeParse({ ...base, totalCap: cap }).success).toBe(false);
  });

  it('rejects unknown keys, including a reason, so the route must split it off first', () => {
    expect(createGrantPackageSchema.safeParse({ ...base, reason: 'Pilot access' }).success).toBe(false);
    expect(updateGrantPackageSchema.safeParse({ redeemedTotal: 0 }).success).toBe(false);
  });

  it('bounds the name and tags like invite generation', () => {
    expect(createGrantPackageSchema.safeParse({ ...base, name: 'n'.repeat(101) }).success).toBe(false);
    expect(createGrantPackageSchema.safeParse({ ...base, tags: ['t'.repeat(101)] }).success).toBe(false);
    expect(
      createGrantPackageSchema.safeParse({ ...base, tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }).success
    ).toBe(false);
    expect(
      createGrantPackageSchema.safeParse({ ...base, tags: Array.from({ length: 20 }, (_, i) => `t${i}`) }).success
    ).toBe(true);
  });

  it('flags a daily cap above the total cap only when both are set', () => {
    expect(grantPackageCapsConflict({ totalCap: 5, dailyCap: 6 })).toBe(true);
    expect(grantPackageCapsConflict({ totalCap: 5, dailyCap: 5 })).toBe(false);
    expect(grantPackageCapsConflict({ totalCap: null, dailyCap: 6 })).toBe(false);
    expect(grantPackageCapsConflict({ totalCap: 5, dailyCap: null })).toBe(false);
  });

  it('accepts a partial edit', () => {
    expect(updateGrantPackageSchema.parse({ totalCap: null })).toEqual({ totalCap: null });
  });
});

describe('package expiry in the admin schemas', () => {
  it('coerces an ISO expiry, keeps null as never, and rejects an empty string', () => {
    expect(createGrantPackageSchema.parse({ ...base, expiresAt: '2026-06-01T23:59:59.999Z' }).expiresAt).toEqual(
      new Date('2026-06-01T23:59:59.999Z')
    );
    expect(updateGrantPackageSchema.parse({ expiresAt: null }).expiresAt).toBeNull();
    expect(updateGrantPackageSchema.safeParse({ expiresAt: '' }).success).toBe(false);
  });
});

describe('grant package landingPath', () => {
  it('accepts a same-origin path, null, and its absence', () => {
    expect(createGrantPackageSchema.safeParse({ ...base, landingPath: '/some/route?x=1' }).success).toBe(true);
    expect(createGrantPackageSchema.safeParse({ ...base, landingPath: null }).success).toBe(true);
    expect(createGrantPackageSchema.safeParse(base).success).toBe(true);
  });

  it.each(['//evil.example', 'https://evil.example', '/login', 'relative/path', '/a\\b'])('rejects %j', landingPath => {
    expect(createGrantPackageSchema.safeParse({ ...base, landingPath }).success).toBe(false);
    expect(updateGrantPackageSchema.safeParse({ landingPath }).success).toBe(false);
  });

  it('lets an update clear the landing with null', () => {
    expect(updateGrantPackageSchema.safeParse({ landingPath: null }).success).toBe(true);
  });
});

describe('inviterDefaultPendingCap', () => {
  it('accepts a positive integer or null and refuses zero or a fraction', () => {
    expect(createGrantPackageSchema.safeParse({ ...base, dailyCap: 5, inviterDefaultPendingCap: 3 }).success).toBe(
      true
    );
    expect(createGrantPackageSchema.safeParse({ ...base, inviterDefaultPendingCap: null }).success).toBe(true);
    expect(createGrantPackageSchema.safeParse({ ...base, inviterDefaultPendingCap: 0 }).success).toBe(false);
    expect(createGrantPackageSchema.safeParse({ ...base, inviterDefaultPendingCap: 1.5 }).success).toBe(false);
  });

  it('flags an assignable package that has no daily cap', () => {
    expect(grantPackageInviterCapConflict({ inviterDefaultPendingCap: 3, dailyCap: null })).toBeTruthy();
    expect(grantPackageInviterCapConflict({ inviterDefaultPendingCap: 3, dailyCap: 5 })).toBeFalsy();
    expect(grantPackageInviterCapConflict({ inviterDefaultPendingCap: null, dailyCap: null })).toBeFalsy();
  });
});

describe('grant package entitlements', () => {
  it('accepts entitlement keys, lowercasing and deduping them', () => {
    const parsed = createGrantPackageSchema.parse({ ...base, entitlements: ['Partner:Pro', 'partner:pro', 'beta:x'] });
    expect(parsed.entitlements).toEqual(['partner:pro', 'beta:x']);
  });

  it('leaves entitlements absent when omitted, so a partial edit never clears them', () => {
    expect(createGrantPackageSchema.parse(base).entitlements).toBeUndefined();
    expect(updateGrantPackageSchema.parse({ name: 'Renamed' })).not.toHaveProperty('entitlements');
  });

  it('rejects an empty key, a non-array and more than 20 keys', () => {
    expect(() => createGrantPackageSchema.parse({ ...base, entitlements: [' '] })).toThrow();
    expect(() => createGrantPackageSchema.parse({ ...base, entitlements: 'partner:pro' })).toThrow();
    const many = Array.from({ length: 21 }, (_, i) => `key:${i}`);
    expect(() => createGrantPackageSchema.parse({ ...base, entitlements: many })).toThrow(/Too many entitlements/);
  });
});

describe('grantPackageUserTags', () => {
  it('returns the tags, then the entitlement keys', () => {
    expect(grantPackageUserTags({ tags: ['beta-cohort'], entitlements: ['partner:pro'] })).toEqual([
      'beta-cohort',
      'partner:pro',
    ]);
  });

  it('handles a package with neither field', () => {
    expect(grantPackageUserTags({})).toEqual([]);
    expect(grantPackageUserTags({ tags: null, entitlements: null })).toEqual([]);
  });

  it('keeps tag spellings exact but skips a key already held as a tag in any case', () => {
    expect(
      grantPackageUserTags({ tags: ['Partner:Pro', 'DEV', 'Dev', 'DEV'], entitlements: ['partner:pro', 'x:y', 'X:Y'] })
    ).toEqual(['Partner:Pro', 'DEV', 'Dev', 'x:y']);
  });
});
