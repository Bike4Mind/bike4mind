import { describe, it, expect, vi, beforeEach } from 'vitest';
import { leave } from './leave';
import { IOrganizationDocument, IUserDocument } from '@bike4mind/common';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import { Permission } from '@bike4mind/common';

describe('organizationService - leave', () => {
  const mockOwnerUser: Partial<IUserDocument> = {
    id: 'owner1',
    name: 'Owner User',
    email: 'owner@example.com',
  };

  const mockMemberUser: Partial<IUserDocument> = {
    id: 'user1',
    name: 'Member User',
    email: 'member@example.com',
  };

  // Production hands `leave` a hydrated Mongoose doc whose `organizationId` is an ObjectId, NOT the
  // string the IUserDocument type advertises (UserModel declares Schema.Types.ObjectId with no
  // stringifying transform). A plain-string fixture makes a strict `===` against the route param
  // pass and hides the whole class of bug where the service forgets to normalize - which is exactly
  // how a never-firing pointer clear shipped. Mimic the runtime shape instead.
  const orgPointer = (id: string) => ({ toString: () => id }) as unknown as IUserDocument['organizationId'];

  const memberUserShare = {
    userId: 'user1',
    permissions: [Permission.read, Permission.update],
  };

  const secondUserShare = {
    userId: 'user2',
    permissions: [Permission.read],
  };

  // Fresh copy per call so mutating `organization` (users/userDetails/adminUserIds) in one test
  // never bleeds into the next.
  const freshOrg = (over: Partial<IOrganizationDocument> = {}): Partial<IOrganizationDocument> => ({
    id: 'org1',
    name: 'Test Organization',
    description: 'Test description',
    userId: 'owner1',
    users: [{ ...memberUserShare }, { ...secondUserShare }],
    userDetails: [
      { id: 'user1', name: 'Member User', email: 'member@example.com', usedCredits: 0, lastCreditUsedAt: null },
      { id: 'user2', name: 'Second User', email: 'second@example.com', usedCredits: 0, lastCreditUsedAt: null },
    ],
    seats: 3,
    personal: false,
    ...over,
  });

  let mockAdapters: any;

  beforeEach(() => {
    vi.resetAllMocks();

    mockAdapters = {
      db: {
        organizations: {
          shareable: {
            findAccessibleById: vi.fn().mockResolvedValue(freshOrg()),
          },
          removeMember: vi.fn().mockResolvedValue(undefined),
        },
        users: {
          update: vi.fn().mockResolvedValue(undefined),
          removeGroupsFromUser: vi.fn().mockResolvedValue(undefined),
        },
        orgArtifactRoles: { deleteForDepartedMember: vi.fn().mockResolvedValue(0) },
        userApiKeys: {
          revokeLiveOrgBilledByUserId: vi.fn().mockResolvedValue([]),
        },
        publishedArtifacts: {
          transferOrgTierOwnership: vi.fn().mockResolvedValue(0),
        },
        // No org groups by default, so the group purge is a no-op unless a test sets some.
        groups: {
          findByOrganization: vi.fn().mockResolvedValue([]),
        },
        // Same for org lakes: no lakes by default, so the lake-access lapse is a no-op.
        dataLakes: {
          findByOrganizationId: vi.fn().mockResolvedValue([]),
          touchIfStable: vi.fn().mockResolvedValue(true),
          update: vi.fn().mockImplementation(async (input: { id: string }) => ({ id: input.id })),
        },
        dataLakeAccessGrants: {
          listByPrincipal: vi.fn().mockResolvedValue([]),
          listActiveByLakes: vi.fn().mockResolvedValue([]),
          upsertGrant: vi.fn().mockResolvedValue(undefined),
        },
        lakeConfigChangeEvents: { record: vi.fn().mockResolvedValue(undefined) },
        grantOffers: { findPendingFor: vi.fn().mockResolvedValue(null), resolve: vi.fn().mockResolvedValue(undefined) },
      },
    };
  });

  it('removes the user from the org users and userDetails', async () => {
    const result = await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(mockAdapters.db.organizations.shareable.findAccessibleById).toHaveBeenCalledWith(mockMemberUser, 'org1');
    expect(mockAdapters.db.organizations.removeMember).toHaveBeenCalledWith('org1', 'user1');
    expect(result).toEqual(
      expect.objectContaining({
        users: [secondUserShare],
        userDetails: [
          { id: 'user2', name: 'Second User', email: 'second@example.com', usedCredits: 0, lastCreditUsedAt: null },
        ],
      })
    );
    expect(result.users).toEqual([secondUserShare]);
  });

  it("clears organizationId when the left org was the user's selected org", async () => {
    const memberWithSelectedOrg = { ...mockMemberUser, organizationId: orgPointer('org1') } as IUserDocument;

    await leave(memberWithSelectedOrg, { id: 'org1' }, mockAdapters);

    expect(mockAdapters.db.users.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user1', organizationId: null })
    );
    // leave must NOT mutate the caller-supplied user (retry-safety, see below).
    expect(memberWithSelectedOrg.organizationId?.toString()).toBe('org1');
  });

  it('clears organizationId when the route id is spelled differently from the stored id', async () => {
    const member = { ...mockMemberUser, organizationId: orgPointer('org1') } as IUserDocument;

    await leave(member, { id: 'ORG1' }, mockAdapters);

    expect(mockAdapters.db.users.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user1', organizationId: null })
    );
  });

  it("does NOT clear organizationId when the user's selected org is a different org", async () => {
    const memberWithOtherOrg = { ...mockMemberUser, organizationId: orgPointer('other-org') } as IUserDocument;

    await leave(memberWithOtherOrg, { id: 'org1' }, mockAdapters);

    expect(mockAdapters.db.users.update).not.toHaveBeenCalled();
    expect(memberWithOtherOrg.organizationId?.toString()).toBe('other-org');
  });

  it('re-issues the org-clear write on a withTransaction retry (no in-memory poisoning)', async () => {
    // withTransaction re-runs the callback against the SAME `user` object on a transient error
    // (leave never re-fetches it). Because leave no longer mutates the user, the guard stays true
    // and the idempotent set-to-null is issued on EVERY attempt. The old code mutated
    // user.organizationId after attempt 1, which flipped the guard false on a commit-time retry
    // and silently skipped the write - leaving a stale organizationId.
    const user = { ...mockMemberUser, organizationId: 'org1', groups: ['g-org1', 'keep'] } as IUserDocument;
    mockAdapters.db.groups.findByOrganization.mockResolvedValue([{ id: 'g-org1' }]);

    await leave(user, { id: 'org1' }, mockAdapters); // attempt 1
    await leave(user, { id: 'org1' }, mockAdapters); // retry

    const orgClearCalls = mockAdapters.db.users.update.mock.calls.filter(([p]: any) => p.organizationId === null);
    expect(orgClearCalls).toHaveLength(2);
    expect(mockAdapters.db.users.removeGroupsFromUser).toHaveBeenCalledWith('user1', ['g-org1']);
    expect(user.organizationId).toBe('org1');
  });

  it('purges the left org group ids from the departing user (via removeGroupsFromUser)', async () => {
    const member = {
      ...mockMemberUser,
      organizationId: 'org1',
      groups: ['g-org1-a', 'g-org1-b', 'g-other'],
    } as IUserDocument;
    mockAdapters.db.groups.findByOrganization.mockResolvedValue([{ id: 'g-org1-a' }, { id: 'g-org1-b' }]);

    await leave(member, { id: 'org1' }, mockAdapters);

    expect(mockAdapters.db.groups.findByOrganization).toHaveBeenCalledWith('org1');
    expect(mockAdapters.db.users.removeGroupsFromUser).toHaveBeenCalledWith('user1', ['g-org1-a', 'g-org1-b']);
    expect(mockAdapters.db.users.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user1', organizationId: null })
    );
  });

  it("purges org groups even when the left org is not the user's selected org", async () => {
    const member = { ...mockMemberUser, organizationId: 'other-org', groups: ['g-org1-a', 'keep'] } as IUserDocument;
    mockAdapters.db.groups.findByOrganization.mockResolvedValue([{ id: 'g-org1-a' }]);

    await leave(member, { id: 'org1' }, mockAdapters);

    expect(mockAdapters.db.users.removeGroupsFromUser).toHaveBeenCalledWith('user1', ['g-org1-a']);
    expect(mockAdapters.db.users.update).not.toHaveBeenCalled(); // selected org untouched
    expect(member.organizationId).toBe('other-org');
  });

  it('drops the departing user from the org adminUserIds', async () => {
    mockAdapters.db.organizations.shareable.findAccessibleById.mockResolvedValue(
      freshOrg({ adminUserIds: ['user1', 'other-admin'] })
    );

    const result = await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(result.adminUserIds).toEqual(['other-admin']);
    expect(result).toEqual(expect.objectContaining({ adminUserIds: ['other-admin'] }));
  });

  it('drops the departing user from their custom role', async () => {
    const role = { id: 'r1', name: 'Auditor', description: '', permissions: ['viewAudit' as const] };
    mockAdapters.db.organizations.shareable.findAccessibleById.mockResolvedValue(
      freshOrg({ customRoles: [{ ...role, memberUserIds: ['user1', 'other'] }] })
    );

    const result = await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(result.customRoles).toEqual([{ ...role, memberUserIds: ['other'] }]);
  });

  it('drops the departing user from the org coOwnerUserIds', async () => {
    mockAdapters.db.organizations.shareable.findAccessibleById.mockResolvedValue(
      freshOrg({ coOwnerUserIds: ['user1', 'other-co-owner'] })
    );

    const result = await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(result.coOwnerUserIds).toEqual(['other-co-owner']);
  });

  it('drops the departing user from the org billingManagerUserIds', async () => {
    mockAdapters.db.organizations.shareable.findAccessibleById.mockResolvedValue(
      freshOrg({ billingManagerUserIds: ['user1', 'other-biller'] })
    );

    const result = await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(result.billingManagerUserIds).toEqual(['other-biller']);
  });

  it('drops the departing user from the org publisherUserIds', async () => {
    mockAdapters.db.organizations.shareable.findAccessibleById.mockResolvedValue(
      freshOrg({ publisherUserIds: ['user1', 'other-writer'] })
    );

    const result = await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(result.publisherUserIds).toEqual(['other-writer']);
  });

  // Load-bearing: without it this file merely mocks the lake repos away, and the departure-side
  // trigger could be deleted from leave.ts with every test here still green.
  it('lapses the departing user lake grants and passes on a lake they created', async () => {
    mockAdapters.db.dataLakes.findByOrganizationId.mockResolvedValue([
      { id: 'lake1', name: 'Team Lake', organizationId: 'org1', createdByUserId: 'user1' },
    ]);
    mockAdapters.db.dataLakeAccessGrants.listByPrincipal.mockResolvedValue([
      { dataLakeId: 'lake1', principalType: 'user', principalId: 'user1', role: 'owner', expiresAt: null },
    ]);

    await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(mockAdapters.db.dataLakes.findByOrganizationId).toHaveBeenCalledWith('org1');
    expect(mockAdapters.db.dataLakeAccessGrants.upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({ principalId: 'user1', expiresAt: expect.any(Date) })
    );
    // Expiring the creator's own grant is not enough on its own - it would drop them into the
    // creator fallback in resolveEffectiveOwnerIds - so the org's billing owner must succeed them.
    expect(mockAdapters.db.dataLakeAccessGrants.upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({ dataLakeId: 'lake1', principalId: 'owner1', role: 'owner', expiresAt: null })
    );
  });

  it("deletes the leaver's roles on the organization's artifacts", async () => {
    await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(mockAdapters.db.orgArtifactRoles.deleteForDepartedMember).toHaveBeenCalledWith('org1', 'user1');
  });

  it("passes the leaver's org-namespace pages to the billing owner", async () => {
    await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(mockAdapters.db.publishedArtifacts.transferOrgTierOwnership).toHaveBeenCalledWith('org1', 'user1', 'owner1');
  });

  it('revokes the leaver org-billed API keys, attributed to the leaver', async () => {
    await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(mockAdapters.db.userApiKeys.revokeLiveOrgBilledByUserId).toHaveBeenCalledWith(mockMemberUser.id, 'org1', {
      revokedBy: mockMemberUser.id,
      revokedReason: 'org-membership-ended',
    });
  });

  it('throws NotFoundError when organization is not found', async () => {
    mockAdapters.db.organizations.shareable.findAccessibleById.mockResolvedValue(null);

    await expect(leave(mockMemberUser as IUserDocument, { id: 'nonexistent-org' }, mockAdapters)).rejects.toThrow(
      NotFoundError
    );
    expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
  });

  it('throws BadRequestError when a user tries to leave their own organization', async () => {
    await expect(leave(mockOwnerUser as IUserDocument, { id: 'org1' }, mockAdapters)).rejects.toThrow(BadRequestError);
    expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
  });

  it('validates and secures parameters', async () => {
    const leaveParams = {
      id: 'org1',
      // @ts-ignore - extra parameter to prove it is stripped by secureParameters
      extraParam: 'should be ignored',
    };

    await leave(mockMemberUser as IUserDocument, leaveParams, mockAdapters);

    expect(mockAdapters.db.organizations.shareable.findAccessibleById).toHaveBeenCalledWith(mockMemberUser, 'org1');
    expect(mockAdapters.db.organizations.removeMember).toHaveBeenCalledWith('org1', 'user1');
  });

  it('initializes userDetails as an empty array when it is null', async () => {
    mockAdapters.db.organizations.shareable.findAccessibleById.mockResolvedValue(freshOrg({ userDetails: null }));

    const result = await leave(mockMemberUser as IUserDocument, { id: 'org1' }, mockAdapters);

    expect(result).toEqual(expect.objectContaining({ userDetails: [], users: [secondUserShare] }));
  });
});
