import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mayManagePublication, mayUnpublishPublication, ownerHoldsPublication } from './publicationControl';

const { mockOrgFindById } = vi.hoisted(() => ({ mockOrgFindById: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  Organization: {
    findById: (...a: unknown[]) => ({
      select: () => ({ lean: () => Promise.resolve(mockOrgFindById(...a)) }),
    }),
  },
}));

const ORG = 'b'.repeat(24);
const orgPage = { ownerId: 'owner1', tier: 'organization' as const, scopeId: ORG, publishedAs: null, ownerOnly: false };
const userPage = { ownerId: 'owner1', tier: 'user' as const, scopeId: 'owner1', publishedAs: null, ownerOnly: false };

const roster = (over: Record<string, unknown> = {}) => ({
  userId: 'boss',
  users: [{ userId: 'owner1' }, { userId: 'mgr' }, { userId: 'member' }, { userId: 'billing' }],
  adminUserIds: ['mgr'],
  billingManagerUserIds: ['billing'],
  ...over,
});

beforeEach(() => {
  mockOrgFindById.mockReset().mockResolvedValue(roster());
});

describe('ownerHoldsPublication', () => {
  it('holds a user-tier page without an org lookup', async () => {
    expect(await ownerHoldsPublication(userPage, 'owner1')).toBe(true);
    expect(mockOrgFindById).not.toHaveBeenCalled();
  });

  it('is false for anyone but the owner', async () => {
    expect(await ownerHoldsPublication(orgPage, 'member')).toBe(false);
  });

  it('holds an org-tier page only while the owner is on the roster', async () => {
    expect(await ownerHoldsPublication(orgPage, 'owner1')).toBe(true);
    mockOrgFindById.mockResolvedValue(roster({ users: [{ userId: 'mgr' }] }));
    expect(await ownerHoldsPublication(orgPage, 'owner1')).toBe(false);
  });

  it('is false when the scope id is not an object id or the org is gone', async () => {
    expect(await ownerHoldsPublication({ ...orgPage, scopeId: 'not-an-id' }, 'owner1')).toBe(false);
    mockOrgFindById.mockResolvedValue(null);
    expect(await ownerHoldsPublication(orgPage, 'owner1')).toBe(false);
  });
});

describe('mayManagePublication', () => {
  it('lets a platform admin manage anything', async () => {
    expect(await mayManagePublication(orgPage, { id: 'x', isAdmin: true })).toBe(true);
  });

  it('keeps user-tier pages owner-only', async () => {
    expect(await mayManagePublication(userPage, { id: 'owner1' })).toBe(true);
    expect(await mayManagePublication(userPage, { id: 'mgr' })).toBe(false);
  });

  it('lets the current-member owner, the org owner and a manager manage an org-tier page', async () => {
    expect(await mayManagePublication(orgPage, { id: 'owner1' })).toBe(true);
    expect(await mayManagePublication(orgPage, { id: 'boss' })).toBe(true);
    expect(await mayManagePublication(orgPage, { id: 'mgr' })).toBe(true);
  });

  it('refuses a plain member who is not the owner', async () => {
    expect(await mayManagePublication(orgPage, { id: 'member' })).toBe(false);
  });

  it('refuses a billing manager, whose role does not grant manageContent', async () => {
    expect(await mayManagePublication(orgPage, { id: 'billing' })).toBe(false);
  });

  it('refuses an owner who has left, while a manager can still reclaim the page', async () => {
    mockOrgFindById.mockResolvedValue(roster({ users: [{ userId: 'mgr' }] }));
    expect(await mayManagePublication(orgPage, { id: 'owner1' })).toBe(false);
    expect(await mayManagePublication(orgPage, { id: 'mgr' })).toBe(true);
  });

  it('refuses a manager whose roster row is gone', async () => {
    mockOrgFindById.mockResolvedValue(roster({ users: [{ userId: 'owner1' }] }));
    expect(await mayManagePublication(orgPage, { id: 'mgr' })).toBe(false);
  });

  it.each([
    ['its owner', { id: 'owner1' }, true],
    ['a platform admin', { id: 'x', isAdmin: true }, false],
    ['the org owner', { id: 'boss' }, false],
    ['a manager', { id: 'mgr' }, false],
  ])('answers for an owner-only org-tier page: %s', async (_name, user, expected) => {
    expect(await mayManagePublication({ ...orgPage, ownerOnly: true }, user)).toBe(expected);
  });

  it('refuses the owner of an owner-only page who has left the org', async () => {
    mockOrgFindById.mockResolvedValue(roster({ users: [{ userId: 'mgr' }] }));
    expect(await mayManagePublication({ ...orgPage, ownerOnly: true }, { id: 'owner1' })).toBe(false);
  });
});

describe('mayUnpublishPublication', () => {
  it('keeps the take-down right of an admin and a manager on an owner-only page', async () => {
    const page = { ...orgPage, ownerOnly: true };
    expect(await mayUnpublishPublication(page, { id: 'x', isAdmin: true })).toBe(true);
    expect(await mayUnpublishPublication(page, { id: 'mgr' })).toBe(true);
    expect(await mayUnpublishPublication(page, { id: 'member' })).toBe(false);
  });
});
