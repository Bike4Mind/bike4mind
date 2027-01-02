import { describe, it, expect } from 'vitest';
import { mayRepublishSlug } from './slugOwnership';

describe('mayRepublishSlug', () => {
  const existing = { ownerId: 'owner1', tier: 'user' as const, scopeId: 'owner1', publishedAs: null, ownerOnly: false };

  it.each([
    ['owner', { id: 'owner1' }, true],
    ['non-owner', { id: 'member2' }, false],
    ['non-owner, isAdmin undefined', { id: 'member2', isAdmin: undefined }, false],
    ['non-owner, isAdmin false', { id: 'member2', isAdmin: false }, false],
    ['admin', { id: 'admin9', isAdmin: true }, true],
  ])('%s', async (_label, user, expected) => {
    expect(await mayRepublishSlug(existing, user)).toBe(expected);
  });

  it.each([
    ['owner', { id: 'owner1' }, true],
    ['admin', { id: 'admin9', isAdmin: true }, false],
  ])('owner-only page: %s', async (_label, user, expected) => {
    expect(await mayRepublishSlug({ ...existing, ownerOnly: true }, user)).toBe(expected);
  });
});
