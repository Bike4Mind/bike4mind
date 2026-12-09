import { describe, expect, it } from 'vitest';
import { isInternalActor } from '@bike4mind/common';
import { consistsOnlyOfInternalActors } from './internalActors';

describe('isInternalActor', () => {
  const domains = ['staff.example'];
  it.each([
    ['an admin', { isAdmin: true }],
    ['a system account', { isSystem: true }],
    ['a test account', { isSynthetic: true }],
    ['an Internal-flagged account', { isInternal: true }],
    ['an org service account', { serviceAccountOrganizationId: 'org1' }],
    ['a staff-domain email', { email: 'Dev@Staff.Example' }],
  ])('treats %s as internal', (_label, account) => {
    expect(isInternalActor(account, domains)).toBe(true);
  });

  it('treats an ordinary customer as external', () => {
    expect(isInternalActor({ email: 'a@customer.example', isAdmin: false }, domains)).toBe(false);
    expect(isInternalActor({ email: 'x@notstaff.example' }, domains)).toBe(false);
  });
});

describe('consistsOnlyOfInternalActors', () => {
  const internal = new Set(['a', 'b']);
  it('is true only when every account is internal', () => {
    expect(consistsOnlyOfInternalActors(['a', 'b'], internal)).toBe(true);
    expect(consistsOnlyOfInternalActors(['a', 'c'], internal)).toBe(false);
    expect(consistsOnlyOfInternalActors([], internal)).toBe(false);
  });
});
