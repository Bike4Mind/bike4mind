import { describe, expect, it } from 'vitest';
import { EmailRecipientFilterSchema, isInternalOnlyAudience } from './emailRecipientFilter';

const staffDomains = ['staff.example'];

describe('EmailRecipientFilterSchema', () => {
  it('accepts the internal_staff segment alone or with hand-picked people', () => {
    expect(EmailRecipientFilterSchema.safeParse({ segment: 'internal_staff' }).success).toBe(true);
    expect(
      EmailRecipientFilterSchema.safeParse({
        segment: 'internal_staff',
        specificEmails: ['guest@other.example'],
        userIds: ['u1'],
      }).success
    ).toBe(true);
  });

  it.each([{ allUsers: true }, { allSubscribers: true }, { all: true }])(
    'rejects the segment combined with %o',
    everyone => {
      const result = EmailRecipientFilterSchema.safeParse({ segment: 'internal_staff', ...everyone });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['segment']);
    }
  );

  it('accepts the logged_in_users segment, but not with an everyone flag', () => {
    expect(EmailRecipientFilterSchema.safeParse({ segment: 'logged_in_users' }).success).toBe(true);
    expect(EmailRecipientFilterSchema.safeParse({ segment: 'logged_in_users', allUsers: true }).success).toBe(false);
  });

  it('rejects an unknown segment', () => {
    expect(EmailRecipientFilterSchema.safeParse({ segment: 'everyone' }).success).toBe(false);
  });

  it('rejects a specific email that is not an address', () => {
    expect(EmailRecipientFilterSchema.safeParse({ specificEmails: ['not-an-email'] }).success).toBe(false);
  });

  it('keeps accepting the existing audiences', () => {
    expect(EmailRecipientFilterSchema.safeParse({ allUsers: true, allSubscribers: true }).success).toBe(true);
    expect(EmailRecipientFilterSchema.safeParse({ specificEmails: ['a@b.example'] }).success).toBe(true);
  });
});

describe('isInternalOnlyAudience', () => {
  it('is true for the internal_staff segment', () => {
    expect(isInternalOnlyAudience({ segment: 'internal_staff' }, staffDomains)).toBe(true);
  });

  it('is false for the logged_in_users segment, which reaches people outside the team', () => {
    expect(isInternalOnlyAudience({ segment: 'logged_in_users' }, staffDomains)).toBe(false);
    expect(
      isInternalOnlyAudience({ segment: 'logged_in_users', specificEmails: ['a@staff.example'] }, staffDomains, [
        'a@staff.example',
      ])
    ).toBe(false);
  });

  it('is true for specific emails that are all on staff domains', () => {
    expect(isInternalOnlyAudience({ specificEmails: ['a@staff.example', 'B@STAFF.example'] }, staffDomains)).toBe(true);
  });

  it('is false when any specific email is off the staff domains', () => {
    expect(
      isInternalOnlyAudience({ segment: 'internal_staff', specificEmails: ['a@other.example'] }, staffDomains)
    ).toBe(false);
  });

  it('checks the addresses user ids resolved to', () => {
    expect(isInternalOnlyAudience({ userIds: ['u1'] }, staffDomains, ['a@staff.example'])).toBe(true);
    expect(isInternalOnlyAudience({ userIds: ['u1'] }, staffDomains, ['a@other.example'])).toBe(false);
    expect(isInternalOnlyAudience({ userIds: ['u1'] }, staffDomains)).toBe(false);
  });

  it.each([{ allUsers: true }, { allSubscribers: true }, { all: true }, { subscriberIds: ['s1'] }])(
    'is false for %o',
    filter => {
      expect(isInternalOnlyAudience(filter, staffDomains)).toBe(false);
    }
  );

  it('is false for an empty or missing audience', () => {
    expect(isInternalOnlyAudience({}, staffDomains)).toBe(false);
    expect(isInternalOnlyAudience(undefined, staffDomains)).toBe(false);
  });

  it('is false when no staff domains are configured, even for the segment', () => {
    expect(isInternalOnlyAudience({ segment: 'internal_staff' }, [])).toBe(false);
  });
});
