import { beforeEach, describe, expect, it, vi } from 'vitest';
import { organizationAudience } from './organizationAudience';

const { userFindById, orgFindById } = vi.hoisted(() => ({ userFindById: vi.fn(), orgFindById: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  User: { findById: (id: string) => ({ select: () => ({ lean: async () => userFindById(id) }) }) },
  Organization: { findById: (id: string) => ({ select: () => ({ lean: async () => orgFindById(id) }) }) },
}));

const ORG_A = 'a'.repeat(24);
const ORG_B = 'b'.repeat(24);
const OWNER = 'owner1';
const roster = (members: string[]) => ({ userId: 'boss', users: members.map(userId => ({ userId })) });

beforeEach(() => {
  userFindById.mockReset();
  orgFindById.mockReset();
});

describe('organizationAudience', () => {
  it.each([
    ['user', 'private'],
    ['user', 'public'],
    ['project', 'project'],
    ['organization', 'organization'],
  ] as const)('records no org for a %s page at %s visibility, without a lookup', async (tier, visibility) => {
    expect(await organizationAudience({ tier, visibility, ownerId: OWNER, current: ORG_A })).toEqual({
      ok: true,
      organizationId: null,
    });
    expect(userFindById).not.toHaveBeenCalled();
    expect(orgFindById).not.toHaveBeenCalled();
  });

  it("records the owner's active org", async () => {
    userFindById.mockResolvedValue({ organizationId: ORG_A });
    orgFindById.mockResolvedValue(roster([OWNER]));
    const result = await organizationAudience({ tier: 'user', visibility: 'organization', ownerId: OWNER });
    expect(result).toEqual({ ok: true, organizationId: ORG_A });
    expect(userFindById).toHaveBeenCalledWith(OWNER);
  });

  it("keeps the page's current org while the owner is still a member, whatever their active org", async () => {
    userFindById.mockResolvedValue({ organizationId: ORG_B });
    orgFindById.mockResolvedValue(roster([OWNER]));
    const result = await organizationAudience({
      tier: 'project',
      visibility: 'organization',
      ownerId: OWNER,
      current: ORG_A,
    });
    expect(result).toEqual({ ok: true, organizationId: ORG_A });
    expect(userFindById).not.toHaveBeenCalled();
  });

  it("moves to the owner's active org once they have left the current one", async () => {
    userFindById.mockResolvedValue({ organizationId: ORG_B });
    orgFindById.mockImplementation(async (id: string) => (id === ORG_A ? roster([]) : roster([OWNER])));
    const result = await organizationAudience({
      tier: 'user',
      visibility: 'organization',
      ownerId: OWNER,
      current: ORG_A,
    });
    expect(result).toEqual({ ok: true, organizationId: ORG_B });
  });

  it.each([
    ['has no active org', { organizationId: null }, roster([OWNER])],
    ['is not on their active org roster', { organizationId: ORG_A }, roster([])],
    ['points at an org that no longer exists', { organizationId: ORG_A }, null],
    ['no longer exists', null, null],
  ])('refuses when the owner %s', async (_case, owner, org) => {
    userFindById.mockResolvedValue(owner);
    orgFindById.mockResolvedValue(org);
    const result = await organizationAudience({ tier: 'user', visibility: 'organization', ownerId: OWNER });
    expect(result).toMatchObject({ ok: false, code: 'invalid_override' });
  });
});
