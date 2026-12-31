import { beforeEach, describe, expect, it, vi } from 'vitest';
import { organizationAudience } from './organizationAudience';

const { userFindById, orgFindById, findMembershipOrgIds } = vi.hoisted(() => ({
  userFindById: vi.fn(),
  orgFindById: vi.fn(),
  findMembershipOrgIds: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  User: { findById: (id: string) => ({ select: () => ({ lean: async () => userFindById(id) }) }) },
  Organization: { findById: (id: string) => ({ select: () => ({ lean: async () => orgFindById(id) }) }) },
  organizationRepository: { findMembershipOrgIds },
}));

const ORG_A = 'a'.repeat(24);
const ORG_B = 'b'.repeat(24);
const OWNER = 'owner1';
const roster = (members: string[]) => ({ userId: 'boss', users: members.map(userId => ({ userId })) });

beforeEach(() => {
  userFindById.mockReset();
  orgFindById.mockReset();
  findMembershipOrgIds.mockReset().mockResolvedValue([]);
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

  it("records the owner's saved account when it is one of their organizations", async () => {
    userFindById.mockResolvedValue({ organizationId: ORG_A });
    findMembershipOrgIds.mockResolvedValue([ORG_B, ORG_A]);
    const result = await organizationAudience({ tier: 'user', visibility: 'organization', ownerId: OWNER });
    expect(result).toEqual({ ok: true, organizationId: ORG_A });
    expect(userFindById).toHaveBeenCalledWith(OWNER);
  });

  it('records the only org of an owner whose account is personal', async () => {
    userFindById.mockResolvedValue({ organizationId: null });
    findMembershipOrgIds.mockResolvedValue([ORG_B]);
    expect(await organizationAudience({ tier: 'user', visibility: 'organization', ownerId: OWNER })).toEqual({
      ok: true,
      organizationId: ORG_B,
    });
  });

  it('records the org the publisher picked over the saved account', async () => {
    userFindById.mockResolvedValue({ organizationId: ORG_A });
    findMembershipOrgIds.mockResolvedValue([ORG_A, ORG_B]);
    const page = { tier: 'user', visibility: 'organization', ownerId: OWNER, requested: ORG_B } as const;
    expect(await organizationAudience(page)).toEqual({ ok: true, organizationId: ORG_B });
  });

  it('refuses a picked org the owner has left, without falling back to another', async () => {
    userFindById.mockResolvedValue({ organizationId: ORG_A });
    findMembershipOrgIds.mockResolvedValue([ORG_A]);
    const page = { tier: 'user', visibility: 'organization', ownerId: OWNER, requested: ORG_B } as const;
    expect(await organizationAudience(page)).toMatchObject({ ok: false, code: 'not_organization_member' });
  });

  it('refuses to guess between several orgs', async () => {
    userFindById.mockResolvedValue({ organizationId: null });
    findMembershipOrgIds.mockResolvedValue([ORG_A, ORG_B]);
    const page = { tier: 'user', visibility: 'organization', ownerId: OWNER } as const;
    expect(await organizationAudience(page)).toMatchObject({ ok: false, code: 'invalid_override' });
  });

  it("keeps the page's current org while the owner is still a member, whatever account they use", async () => {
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

  it("moves to the owner's own org once they have left the current one", async () => {
    userFindById.mockResolvedValue({ organizationId: ORG_B });
    orgFindById.mockResolvedValue(roster([]));
    findMembershipOrgIds.mockResolvedValue([ORG_B]);
    const result = await organizationAudience({
      tier: 'user',
      visibility: 'organization',
      ownerId: OWNER,
      current: ORG_A,
    });
    expect(result).toEqual({ ok: true, organizationId: ORG_B });
  });

  it.each([
    ['belongs to no organization, even with one saved', { organizationId: ORG_A }, []],
    ['no longer exists', null, [ORG_A]],
  ])('refuses when the owner %s', async (_case, owner, memberOrgIds) => {
    userFindById.mockResolvedValue(owner);
    findMembershipOrgIds.mockResolvedValue(memberOrgIds);
    const result = await organizationAudience({ tier: 'user', visibility: 'organization', ownerId: OWNER });
    expect(result).toMatchObject({ ok: false, code: 'invalid_override' });
  });
});
