import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spaceReachOf } from '@bike4mind/common';

const { liveSpaceIdsForUser, findMembershipOrgIds } = vi.hoisted(() => ({
  liveSpaceIdsForUser: vi.fn(),
  findMembershipOrgIds: vi.fn(),
}));

vi.mock('../dataLakes/lakeSpaceMembership', () => ({ liveSpaceIdsForUser }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findMembershipOrgIds },
}));

import { withSpaceReach } from './spaceReach';

beforeEach(() => {
  liveSpaceIdsForUser.mockReset();
  findMembershipOrgIds.mockReset();
});

describe('withSpaceReach', () => {
  it("attaches the account's live Spaces and own org memberships to the same object", async () => {
    liveSpaceIdsForUser.mockResolvedValue(['s1']);
    findMembershipOrgIds.mockResolvedValue(['o1']);
    const user = { id: 'u1' };
    expect(await withSpaceReach(user)).toBe(user);
    expect(spaceReachOf(user)).toEqual({ spaceIds: ['s1'], organizationIds: ['o1'] });
    expect(findMembershipOrgIds).toHaveBeenCalledWith('u1');
  });

  it('looks up once per user object', async () => {
    liveSpaceIdsForUser.mockResolvedValue(['s1']);
    findMembershipOrgIds.mockResolvedValue([]);
    const user = { id: 'u1' };
    await withSpaceReach(user);
    await withSpaceReach(user);
    expect(liveSpaceIdsForUser).toHaveBeenCalledTimes(1);
  });

  it('skips the org lookup for a user in no Space (also the flag-off case)', async () => {
    liveSpaceIdsForUser.mockResolvedValue([]);
    const user = await withSpaceReach({ id: 'u1' });
    expect(spaceReachOf(user)).toEqual({ spaceIds: [], organizationIds: [] });
    expect(findMembershipOrgIds).not.toHaveBeenCalled();
  });
});
