import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockListingFind = vi.fn();
vi.mock('@bike4mind/database/models/ai/SkillListingModel', () => ({
  CLOSED_LISTING_STATUSES: ['delisted', 'withdrawn'],
  SkillListing: { find: (...a: unknown[]) => ({ lean: async () => mockListingFind(...a) }) },
}));

import { Permission } from '@bike4mind/common';
import {
  ExposureCeilingError,
  enforceSkillDeleteCeiling,
  enforceSkillExposureCeiling,
  listingAudience,
  refuseUnderExposureCeiling,
  shareWideningAudience,
  skillAudience,
  skillShareAudience,
} from './exposureCeiling';

const unshared = { id: 'skill-1', users: [], isGlobalRead: false, isGlobalWrite: false };
const sharedWithBob = { ...unshared, users: [{ userId: 'bob', permissions: [Permission.read] }] };

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ExposureCeilingError);
  return error as ExposureCeilingError;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockListingFind.mockResolvedValue([]);
});

describe('audiences', () => {
  it('counts public and unlisted listings as public, organization and Space listings as organization', () => {
    expect(listingAudience('public')).toBe('public');
    expect(listingAudience('unlisted')).toBe('public');
    expect(listingAudience('organization')).toBe('organization');
    expect(listingAudience('space')).toBe('organization');
  });

  it('counts a global or system skill as public, a shared or organization skill as organization', () => {
    expect(skillShareAudience(unshared)).toBe('private');
    expect(skillShareAudience(sharedWithBob)).toBe('organization');
    expect(skillShareAudience({ ...unshared, organizationId: 'org-1' })).toBe('organization');
    expect(skillShareAudience({ ...sharedWithBob, isGlobalRead: true })).toBe('public');
    expect(skillShareAudience({ ...unshared, isSystem: true })).toBe('public');
  });

  it("widens a skill's audience to its live listings", async () => {
    mockListingFind.mockResolvedValue([{ visibility: 'space' }, { visibility: 'unlisted' }]);
    expect(await skillAudience(sharedWithBob)).toBe('public');
    expect(mockListingFind.mock.calls[0][0]).toMatchObject({
      sourceSkillId: 'skill-1',
      deletedAt: null,
      status: { $nin: ['delisted', 'withdrawn'] },
    });
  });
});

describe('enforceSkillExposureCeiling', () => {
  it('refuses an audience beyond the ceiling with a 403 that names both', async () => {
    const error = await refusal(enforceSkillExposureCeiling('private', 'Sharing this skill', 'organization'));
    expect(error.statusCode).toBe(403);
    expect(error.additionalInfo).toEqual({
      errorCode: 'exposure_ceiling_exceeded',
      exposure_ceiling: 'private',
      audience: 'organization',
    });
    expect(error.message).toMatch(/^Sharing this skill would reach .*\(organization\), beyond this API key's/);
    expect(error.message).toMatch(/in the browser, or with a key whose exposure ceiling is organization or wider/);

    expect((await refusal(enforceSkillExposureCeiling('organization', 'Publishing', 'public'))).message).toMatch(
      /exposure ceiling is public\.$/
    );
  });

  it('passes an audience at or below the ceiling, and a write that widens nothing', async () => {
    await expect(enforceSkillExposureCeiling('organization', 'x', 'organization')).resolves.toBeUndefined();
    await expect(enforceSkillExposureCeiling('public', 'x', 'organization')).resolves.toBeUndefined();
    await expect(enforceSkillExposureCeiling('private', 'x', 'private')).resolves.toBeUndefined();
    await expect(enforceSkillExposureCeiling('private', 'x', undefined)).resolves.toBeUndefined();
  });

  it('passes without a ceiling and never works out the audience', async () => {
    const audience = vi.fn(() => 'public' as const);
    await expect(enforceSkillExposureCeiling(undefined, 'x', audience)).resolves.toBeUndefined();
    expect(audience).not.toHaveBeenCalled();
  });

  it('refuses a withdrawal under any ceiling, and only under one', () => {
    for (const ceiling of ['private', 'organization', 'public'] as const) {
      expect(() => refuseUnderExposureCeiling(ceiling, 'Withdrawing a Skill Market listing')).toThrow(
        ExposureCeilingError
      );
    }
    expect(() => refuseUnderExposureCeiling(undefined, 'Withdrawing a Skill Market listing')).not.toThrow();
  });
});

describe('shareWideningAudience', () => {
  it('names the new share audience when a person or a permission is added', () => {
    expect(shareWideningAudience(unshared, { users: [{ userId: 'bob', permissions: [Permission.read] }] })).toBe(
      'organization'
    );
    expect(
      shareWideningAudience(sharedWithBob, {
        users: [{ userId: 'bob', permissions: [Permission.read, Permission.update] }],
      })
    ).toBe('organization');
    expect(shareWideningAudience(unshared, { isGlobalRead: true })).toBe('public');
  });

  it('widens nothing when access is only removed or left as it was', () => {
    expect(shareWideningAudience(sharedWithBob, { users: [] })).toBeUndefined();
    expect(shareWideningAudience(sharedWithBob, { users: sharedWithBob.users })).toBeUndefined();
    expect(shareWideningAudience({ ...sharedWithBob, isGlobalRead: true }, { isGlobalRead: false })).toBeUndefined();
  });
});

describe('enforceSkillDeleteCeiling', () => {
  it('refuses deleting a listed skill under any ceiling, since the delete withdraws the listing', async () => {
    mockListingFind.mockResolvedValue([{ visibility: 'organization' }]);
    const error = await refusal(enforceSkillDeleteCeiling('public', unshared));
    expect(error.additionalInfo).toEqual({ errorCode: 'exposure_ceiling_exceeded', exposure_ceiling: 'public' });
  });

  it('refuses deleting a skill shared beyond the ceiling, and passes one within it', async () => {
    await refusal(enforceSkillDeleteCeiling('private', sharedWithBob));
    await expect(enforceSkillDeleteCeiling('organization', sharedWithBob)).resolves.toBeUndefined();
    await expect(enforceSkillDeleteCeiling('private', unshared)).resolves.toBeUndefined();
  });

  it('passes without a ceiling and reads no listings', async () => {
    mockListingFind.mockResolvedValue([{ visibility: 'public' }]);
    await expect(enforceSkillDeleteCeiling(undefined, { ...sharedWithBob, isGlobalRead: true })).resolves.toBe(
      undefined
    );
    expect(mockListingFind).not.toHaveBeenCalled();
  });
});
