import { describe, expect, it } from 'vitest';
import { payerOf, payingByCountry } from './payingRollup';
import type { UserFlags } from './signupCohort';

const ctx = { staffRegex: /@staff\.example\.com$/i, testDomains: [] };

describe('payerOf', () => {
  const owners = new Map([['org1', 'owner1']]);

  it('is the subscriber for a personal subscription', () => {
    expect(payerOf({ ownerType: 'User', ownerId: 'user1' }, owners)).toBe('user1');
  });

  it("is the organization's owner for an org subscription", () => {
    expect(payerOf({ ownerType: 'Organization', ownerId: 'org1' }, owners)).toBe('owner1');
  });

  it('is null for an org with no known owner', () => {
    expect(payerOf({ ownerType: 'Organization', ownerId: 'org2' }, owners)).toBeNull();
  });
});

describe('payingByCountry', () => {
  const users = new Map<string, UserFlags>([
    ['p1', { _id: 'p1', email: 'p1@customer.example.com' }],
    ['p2', { _id: 'p2', email: 'p2@customer.example.com' }],
    ['staff', { _id: 'staff', email: 'dev@staff.example.com' }],
    ['admin', { _id: 'admin', email: 'a@customer.example.com', isAdmin: true }],
  ]);
  const countries = new Map([
    ['p1', 'DE'],
    ['p2', 'unknown'],
  ]);

  it('counts one per subscription, so a payer with two subscriptions counts twice', () => {
    expect(payingByCountry(['p1', 'p1', 'p2'], users, ctx, countries)).toEqual({ DE: 2, unknown: 1 });
  });

  it('drops payers outside the Active users population', () => {
    expect(payingByCountry(['p1', 'staff', 'admin'], users, ctx, countries)).toEqual({ DE: 1 });
  });

  it('puts unresolved payers and payers without a country in Unknown', () => {
    expect(payingByCountry([null, 'orphan'], users, ctx, countries)).toEqual({ unknown: 2 });
  });

  it('sums to the counted paying subscriptions', () => {
    const payers = ['p1', 'p2', null, 'staff', 'p1'];
    const split = payingByCountry(payers, users, ctx, countries);
    expect(Object.values(split).reduce((sum, n) => sum + n, 0)).toBe(4);
  });
});
