import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mayManagePublication, mayUnpublishPublication, ownerHoldsPublication } from './publicationControl';

const { mockOrgFindById } = vi.hoisted(() => ({ mockOrgFindById: vi.fn() }));

/** Answers like Mongo: only the fields the query selected. */
const project = (org: Record<string, unknown> | null, fields: string) =>
  org &&
  Object.fromEntries(Object.entries(org).filter(([key]) => fields.split(' ').some(f => f.split('.')[0] === key)));

vi.mock('@bike4mind/database', () => ({
  Organization: {
    findById: (...a: unknown[]) => ({
      select: (fields: string) => ({ lean: async () => project(await mockOrgFindById(...a), fields) }),
    }),
  },
}));

const ORG = 'b'.repeat(24);
const orgPage = { ownerId: 'owner1', tier: 'organization' as const, scopeId: ORG };
const userPage = { ownerId: 'owner1', tier: 'user' as const, scopeId: 'owner1' };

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

  it.each([
    ['manageContent', true],
    ['managePolicies', false],
  ])('a custom role with %s may manage an org page and take down an official post: %s', async (permission, may) => {
    mockOrgFindById.mockResolvedValue(
      roster({ customRoles: [{ id: 'r', name: 'R', permissions: [permission], memberUserIds: ['member'] }] })
    );
    expect(await mayManagePublication(orgPage, { id: 'member' })).toBe(may);
    expect(await mayUnpublishPublication({ ...orgPage, publishedAs: 'organization' }, { id: 'member' })).toBe(may);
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
});
