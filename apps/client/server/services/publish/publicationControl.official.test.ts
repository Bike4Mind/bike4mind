import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  heldPublicationsFilter,
  mayManagePublication,
  mayUnpublishPublication,
  ownerHoldsPublication,
} from './publicationControl';

const { mockOrgFindById, mockOrgFind } = vi.hoisted(() => ({ mockOrgFindById: vi.fn(), mockOrgFind: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  Organization: {
    findById: (...a: unknown[]) => ({
      select: (fields: string) => ({ lean: () => Promise.resolve(mockOrgFindById(fields, ...a)) }),
    }),
    find: () => ({ select: () => ({ lean: () => Promise.resolve(mockOrgFind()) }) }),
  },
}));

const ORG = 'b'.repeat(24);
const OTHER_ORG = 'c'.repeat(24);
const post = {
  ownerId: 'author',
  ownerOnly: false,
  tier: 'organization' as const,
  scopeId: ORG,
  publishedAs: 'organization' as const,
};

const roster = (over: Record<string, unknown> = {}) => ({
  _id: ORG,
  userId: 'boss',
  users: [{ userId: 'author' }, { userId: 'pub' }, { userId: 'mgr' }, { userId: 'member' }],
  adminUserIds: ['mgr'],
  billingManagerUserIds: [],
  publisherUserIds: ['author', 'pub'],
  officialPublishing: { enabled: true },
  ...over,
});

beforeEach(() => {
  mockOrgFindById.mockReset().mockReturnValue(roster());
  mockOrgFind.mockReset().mockReturnValue([roster()]);
});

describe('managing an official post', () => {
  it.each(['boss', 'author', 'pub'])('allows %s, who may publish as the organization', async id => {
    expect(await mayManagePublication(post, { id })).toBe(true);
  });

  it('allows a full platform admin', async () => {
    expect(await mayManagePublication(post, { id: 'x', isAdmin: true })).toBe(true);
  });

  it.each(['mgr', 'member', 'stranger'])('refuses %s, who is not a publisher', async id => {
    expect(await mayManagePublication(post, { id })).toBe(false);
  });

  it('refuses the author once they are no longer a publisher', async () => {
    mockOrgFindById.mockReturnValue(roster({ publisherUserIds: ['pub'] }));
    expect(await mayManagePublication(post, { id: 'author' })).toBe(false);
    expect(await ownerHoldsPublication(post, 'author')).toBe(false);
  });

  it('refuses a listed publisher who has left the organization', async () => {
    mockOrgFindById.mockReturnValue(roster({ users: [{ userId: 'mgr' }] }));
    expect(await mayManagePublication(post, { id: 'author' })).toBe(false);
  });

  it('refuses everyone but a platform admin while official publishing is off', async () => {
    mockOrgFindById.mockReturnValue(roster({ officialPublishing: { enabled: false } }));
    expect(await mayManagePublication(post, { id: 'boss' })).toBe(false);
    expect(await mayManagePublication(post, { id: 'x', isAdmin: true })).toBe(true);
  });

  it('loads the fields the publish right depends on', async () => {
    await mayManagePublication(post, { id: 'pub' });
    const fields = String(mockOrgFindById.mock.calls[0][0]).split(' ');
    expect(fields).toEqual(expect.arrayContaining(['publisherUserIds', 'officialPublishing', 'personal', 'deletedAt']));
  });
});

describe('unpublishing an official post', () => {
  it.each(['boss', 'mgr', 'pub'])('allows %s', async id => {
    expect(await mayUnpublishPublication(post, { id })).toBe(true);
  });

  it.each(['member', 'stranger'])('refuses %s', async id => {
    expect(await mayUnpublishPublication(post, { id })).toBe(false);
  });

  it('lets the owner and managers take a post down while official publishing is off', async () => {
    mockOrgFindById.mockReturnValue(roster({ officialPublishing: { enabled: false } }));
    expect(await mayUnpublishPublication(post, { id: 'boss' })).toBe(true);
    expect(await mayUnpublishPublication(post, { id: 'mgr' })).toBe(true);
    expect(await mayUnpublishPublication(post, { id: 'pub' })).toBe(false);
  });

  it('is the manage rule for a personal page', async () => {
    const page = { ownerId: 'author', tier: 'user' as const, scopeId: 'author', publishedAs: null };
    expect(await mayUnpublishPublication(page, { id: 'author' })).toBe(true);
    expect(await mayUnpublishPublication(page, { id: 'mgr' })).toBe(false);
  });
});

describe('heldPublicationsFilter', () => {
  it('limits official posts to organizations the user may still publish as', async () => {
    mockOrgFind.mockReturnValue([roster(), roster({ _id: OTHER_ORG, publisherUserIds: [] })]);
    expect(await heldPublicationsFilter('author')).toEqual({
      $or: [
        { tier: { $ne: 'organization' } },
        { publishedAs: { $ne: 'organization' }, scopeId: { $in: [ORG, OTHER_ORG] } },
        { publishedAs: 'organization', scopeId: { $in: [ORG] } },
      ],
    });
  });
});
