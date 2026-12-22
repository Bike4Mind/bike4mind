import { describe, expect, it } from 'vitest';
import { OrgSlugSchema, RESERVED_ORG_SLUGS, canPublishAsOrganization, isReservedOrgSlug } from './officialPublishing';

const org = {
  userId: 'owner',
  users: [{ userId: 'owner' }, { userId: 'writer' }, { userId: 'manager' }],
  adminUserIds: ['manager'],
  officialPublishing: { enabled: true },
  publisherUserIds: ['writer', 'gone'],
};

describe('canPublishAsOrganization', () => {
  it('is false when official publishing is not enabled, even for the owner', () => {
    expect(canPublishAsOrganization({ ...org, officialPublishing: { enabled: false } }, 'owner')).toBe(false);
    expect(canPublishAsOrganization({ ...org, officialPublishing: undefined }, 'owner')).toBe(false);
  });

  it('is false for a personal org', () => {
    expect(canPublishAsOrganization({ ...org, personal: true }, 'owner')).toBe(false);
  });

  it('is false for a deleted org, even for the owner', () => {
    expect(canPublishAsOrganization({ ...org, deletedAt: new Date() }, 'owner')).toBe(false);
  });

  it('is true for the owner', () => {
    expect(canPublishAsOrganization(org, 'owner')).toBe(true);
  });

  it('is true for a listed member', () => {
    expect(canPublishAsOrganization(org, 'writer')).toBe(true);
  });

  it('is false for a listed user who is no longer on the roster', () => {
    expect(canPublishAsOrganization(org, 'gone')).toBe(false);
  });

  it('is false for an unlisted manager', () => {
    expect(canPublishAsOrganization(org, 'manager')).toBe(false);
  });

  it('is false for a stranger', () => {
    expect(canPublishAsOrganization(org, 'stranger')).toBe(false);
  });
});

describe('OrgSlugSchema', () => {
  it('trims and lowercases', () => {
    expect(OrgSlugSchema.parse(' Bike4Mind ')).toBe('bike4mind');
  });

  it.each(['ab', 'a'.repeat(41), '-a-b', 'a-b-', 'a--b', 'a_b', 'a b c'])('rejects %s', value => {
    expect(OrgSlugSchema.safeParse(value).success).toBe(false);
  });

  it('accepts 3 and 40 characters', () => {
    expect(OrgSlugSchema.safeParse('abc').success).toBe(true);
    expect(OrgSlugSchema.safeParse('a'.repeat(40)).success).toBe(true);
  });
});

describe('isReservedOrgSlug', () => {
  it('flags reserved words regardless of case', () => {
    expect(isReservedOrgSlug('admin')).toBe(true);
    expect(isReservedOrgSlug('Official')).toBe(true);
    expect(RESERVED_ORG_SLUGS.has('embed')).toBe(true);
  });

  it('lists no word the slug schema already rejects as too short', () => {
    expect([...RESERVED_ORG_SLUGS].filter(word => word.length < 3)).toEqual([]);
  });

  it('allows ordinary words', () => {
    expect(isReservedOrgSlug('acme')).toBe(false);
  });
});
