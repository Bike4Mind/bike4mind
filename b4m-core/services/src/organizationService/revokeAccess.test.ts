import { describe, it, expect, vi, beforeEach } from 'vitest';
import { revokeAccess } from './revokeAccess';
import { InviteType, IOrganizationDocument, IUserDocument } from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/utils';
import { Permission } from '@bike4mind/common';

describe('organizationService - revokeAccess', () => {
  const mockOwnerUser: Partial<IUserDocument> = {
    id: 'owner1',
    name: 'Owner User',
    email: 'owner@example.com',
  };

  const userToRevoke = {
    userId: 'user1',
    name: 'Regular User',
    email: 'user@example.com',
    permissions: [Permission.read, Permission.update],
  };

  const secondUser = {
    userId: 'user2',
    name: 'Second User',
    email: 'second@example.com',
    permissions: [Permission.read],
  };

  const existingOrganization: Partial<IOrganizationDocument> = {
    id: 'org1',
    name: 'Test Organization',
    description: 'Test description',
    userId: 'owner1',
    users: [userToRevoke, secondUser],
    userDetails: [
      { id: 'user1', name: 'Regular User', email: 'user@example.com', usedCredits: 0, lastCreditUsedAt: null },
      { id: 'user2', name: 'Second User', email: 'second@example.com', usedCredits: 0, lastCreditUsedAt: null },
    ],
    seats: 3,
    personal: false,
    createdAt: new Date('2023-01-01'),
    updatedAt: new Date('2023-01-01'),
  };

  let mockAdapters: any;

  beforeEach(() => {
    vi.resetAllMocks();

    mockAdapters = {
      db: {
        organizations: {
          // A FRESH copy per test. `revokeAccess` reassigns `organization.users`/`userDetails` on
          // the document it is handed, so returning the shared module-level fixture let the first
          // test strip `user1` from it for every test that ran after - which stayed invisible only
          // while nothing read the roster before filtering it.
          findById: vi.fn().mockResolvedValue({
            ...existingOrganization,
            users: [...existingOrganization.users!],
            userDetails: [...existingOrganization.userDetails!],
          }),
          removeMember: vi.fn().mockResolvedValue(undefined),
        },
        groups: {
          findByOrganization: vi.fn().mockResolvedValue([]),
        },
        orgArtifactRoles: { deleteForDepartedMember: vi.fn().mockResolvedValue(0) },
        userApiKeys: {
          revokeLiveOrgBilledByUserId: vi.fn().mockResolvedValue([]),
        },
        publishedArtifacts: {
          transferOrgTierOwnership: vi.fn().mockResolvedValue(0),
        },
        users: {
          removeGroupsFromUser: vi.fn().mockResolvedValue(undefined),
          // Default: the removed user has no home-org pointer, so the clear below is a no-op and the
          // org-update assertions in the existing cases stay exact. Cases that exercise the clear
          // override findById.
          findById: vi.fn().mockResolvedValue(null),
          update: vi.fn().mockResolvedValue(undefined),
        },
        invites: {
          findAllByDocumentId: vi.fn().mockResolvedValue([]),
          cancelPendingRecipient: vi.fn().mockResolvedValue(null),
        },
        // No org lakes by default, so the lake-access lapse is a no-op unless a test sets some and
        // the org-update assertions in the existing cases stay exact.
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

  it('should revoke access for a user from the organization', async () => {
    const revokeParams = {
      id: 'org1',
      userId: 'user1',
    };

    const { organization: result } = await revokeAccess(mockOwnerUser as IUserDocument, revokeParams, mockAdapters);

    expect(mockAdapters.db.organizations.findById).toHaveBeenCalledWith('org1');

    const expectedUpdatedOrg = {
      ...existingOrganization,
      users: [secondUser],
      userDetails: [
        { id: 'user2', name: 'Second User', email: 'second@example.com', usedCredits: 0, lastCreditUsedAt: null },
      ],
      coOwnerUserIds: [], // purge normalizes every role list (none appointed here)
      adminUserIds: [],
      billingManagerUserIds: [],
      customRoles: [],
      publisherUserIds: [], // purge normalizes publisherUserIds too
    };

    expect(result).toEqual(expectedUpdatedOrg);
    expect(mockAdapters.db.organizations.removeMember).toHaveBeenCalledWith('org1', 'user1', { block: true });
  });

  it('drops the removed member from their custom role', async () => {
    const role = { id: 'r1', name: 'Auditor', description: '', permissions: ['viewAudit' as const] };
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      customRoles: [{ ...role, memberUserIds: ['user1', 'user2'] }],
    });

    const { organization: result } = await revokeAccess(
      mockOwnerUser as IUserDocument,
      { id: 'org1', userId: 'user1' },
      mockAdapters
    );

    expect(result.customRoles).toEqual([{ ...role, memberUserIds: ['user2'] }]);
  });

  it('drops the removed member from publisherUserIds', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      publisherUserIds: ['user1', 'user2'],
    });

    const { organization: result } = await revokeAccess(
      mockOwnerUser as IUserDocument,
      { id: 'org1', userId: 'user1' },
      mockAdapters
    );

    expect(result.publisherUserIds).toEqual(['user2']);
  });

  it('revokes the removed member org-billed API keys, attributed to the removing admin', async () => {
    mockAdapters.db.userApiKeys.revokeLiveOrgBilledByUserId.mockResolvedValue(['key-1', 'key-2']);

    const { revokedOrgBilledApiKeyIds } = await revokeAccess(
      mockOwnerUser as IUserDocument,
      { id: 'org1', userId: 'user1' },
      mockAdapters
    );

    expect(mockAdapters.db.userApiKeys.revokeLiveOrgBilledByUserId).toHaveBeenCalledWith('user1', 'org1', {
      revokedBy: mockOwnerUser.id,
      revokedReason: 'org-membership-ended',
    });
    expect(revokedOrgBilledApiKeyIds).toEqual(['key-1', 'key-2']);
  });

  it('purges the removed user group ids and drops them from adminUserIds', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      users: [userToRevoke, secondUser],
      userDetails: existingOrganization.userDetails?.map(d => ({ ...d })),
      adminUserIds: ['user1', 'user2'],
    });
    mockAdapters.db.groups.findByOrganization.mockResolvedValue([{ id: 'g-a' }, { id: 'g-b' }]);

    const { organization: result } = await revokeAccess(
      mockOwnerUser as IUserDocument,
      { id: 'org1', userId: 'user1' },
      mockAdapters
    );

    expect(mockAdapters.db.groups.findByOrganization).toHaveBeenCalledWith('org1');
    expect(mockAdapters.db.users.removeGroupsFromUser).toHaveBeenCalledWith('user1', ['g-a', 'g-b']);
    expect(result.adminUserIds).toEqual(['user2']);
    expect(result).toEqual(expect.objectContaining({ adminUserIds: ['user2'] }));
  });

  // Load-bearing: without it this file merely mocks the lake repos away, and the departure-side
  // trigger could be deleted from revokeAccess.ts with every test here still green.
  it('lapses the removed user lake grants and passes on a lake they created', async () => {
    mockAdapters.db.dataLakes.findByOrganizationId.mockResolvedValue([
      { id: 'lake1', name: 'Team Lake', organizationId: 'org1', createdByUserId: 'user1' },
    ]);
    mockAdapters.db.dataLakeAccessGrants.listByPrincipal.mockResolvedValue([
      { dataLakeId: 'lake1', principalType: 'user', principalId: 'user1', role: 'owner', expiresAt: null },
    ]);

    await revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.dataLakes.findByOrganizationId).toHaveBeenCalledWith('org1');
    expect(mockAdapters.db.dataLakeAccessGrants.upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({ principalId: 'user1', expiresAt: expect.any(Date) })
    );
    // The removing admin is the attributed principal on both writes.
    expect(mockAdapters.db.dataLakeAccessGrants.upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        dataLakeId: 'lake1',
        principalId: 'owner1',
        role: 'owner',
        grantedByUserId: 'owner1',
        expiresAt: null,
      })
    );
  });

  it('should throw NotFoundError when organization is not found', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue(null);

    await expect(
      revokeAccess(mockOwnerUser as IUserDocument, { id: 'nonexistent-org', userId: 'user1' }, mockAdapters)
    ).rejects.toThrow(NotFoundError);

    expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
  });

  it('lets an org manager (adminUserIds, on the roster) revoke a plain member', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      users: [...existingOrganization.users!],
      userDetails: [...existingOrganization.userDetails!],
      adminUserIds: ['user2'],
    });

    await revokeAccess({ id: 'user2' } as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.organizations.removeMember).toHaveBeenCalledWith('org1', 'user1', { block: true });
  });

  // Removal purges adminUserIds, so this would let a manager edit the Managers list.
  it('refuses a manager removing another manager, and removes nothing', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      users: [...existingOrganization.users!],
      userDetails: [...existingOrganization.userDetails!],
      adminUserIds: ['user1', 'user2'],
    });

    await expect(
      revokeAccess({ id: 'user2' } as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters)
    ).rejects.toThrow(ForbiddenError);

    expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
  });

  it.each(['coOwnerUserIds', 'adminUserIds'] as const)(
    'lets a co-owner remove a %s holder unless it is a co-owner',
    async field => {
      mockAdapters.db.organizations.findById.mockResolvedValue({
        ...existingOrganization,
        users: [...existingOrganization.users!],
        userDetails: [...existingOrganization.userDetails!],
        adminUserIds: field === 'adminUserIds' ? ['user1'] : [],
        coOwnerUserIds: field === 'coOwnerUserIds' ? ['user2', 'user1'] : ['user2'],
      });
      const removal = revokeAccess({ id: 'user2' } as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

      if (field === 'coOwnerUserIds') {
        await expect(removal).rejects.toThrow(ForbiddenError);
        expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
      } else {
        await expect(removal).resolves.toBeDefined();
      }
    }
  );

  it('points a manager removing themselves at leaving instead', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      users: [...existingOrganization.users!],
      userDetails: [...existingOrganization.userDetails!],
      adminUserIds: ['user1', 'user2'],
    });

    await expect(
      revokeAccess({ id: 'user2' } as IUserDocument, { id: 'org1', userId: 'user2' }, mockAdapters)
    ).rejects.toThrow(BadRequestError);

    expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
  });

  it('lets the billing owner remove a manager', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      users: [...existingOrganization.users!],
      userDetails: [...existingOrganization.userDetails!],
      adminUserIds: ['user1', 'user2'],
    });

    await revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.organizations.removeMember).toHaveBeenCalledWith('org1', 'user1', { block: true });
  });

  it('lets a platform admin remove a manager', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      users: [...existingOrganization.users!],
      userDetails: [...existingOrganization.userDetails!],
      adminUserIds: ['user1', 'user2'],
    });

    await revokeAccess(
      { id: 'platform-admin', isAdmin: true } as IUserDocument,
      { id: 'org1', userId: 'user1' },
      mockAdapters
    );

    expect(mockAdapters.db.organizations.removeMember).toHaveBeenCalledWith('org1', 'user1', { block: true });
  });

  it('refuses a manager who is no longer on the roster, and removes nothing', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      users: [...existingOrganization.users!],
      userDetails: [...existingOrganization.userDetails!],
      adminUserIds: ['stale-manager'],
    });

    await expect(
      revokeAccess({ id: 'stale-manager' } as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters)
    ).rejects.toThrow(NotFoundError);

    expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
  });

  it('should throw NotFoundError when the user is not owner or manager', async () => {
    const revokeParams = {
      id: 'org1',
      userId: 'user1',
    };

    const unauthorizedUser: Partial<IUserDocument> = {
      id: 'unauthorized-user',
      name: 'Unauthorized User',
      email: 'unauthorized@example.com',
    };

    await expect(revokeAccess(unauthorizedUser as IUserDocument, revokeParams, mockAdapters)).rejects.toThrow(
      NotFoundError
    );

    expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
  });

  it('refuses a target who is not a member, without lapsing any of their lake grants', async () => {
    // The roster filter is a no-op for a non-member, so nothing here would have failed loudly. What
    // makes it matter is the purge: an authorized org admin naming an arbitrary userId must not be
    // able to expire that user's grants on this org's lakes.
    mockAdapters.db.dataLakes.findByOrganizationId.mockResolvedValue([
      { id: 'lake1', organizationId: 'org1', createdByUserId: 'outsider' },
    ]);

    await expect(
      revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'outsider' }, mockAdapters)
    ).rejects.toThrow(NotFoundError);

    expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
    expect(mockAdapters.db.users.removeGroupsFromUser).not.toHaveBeenCalled();
    expect(mockAdapters.db.dataLakeAccessGrants.upsertGrant).not.toHaveBeenCalled();
  });

  it('refuses to remove the billing owner, who cannot actually be detached from the org', async () => {
    // `isCurrentOrgMember` admits the billing owner, so without an explicit refusal the removal
    // reaches the purge - and nothing here clears `organization.userId`. The target would keep the
    // owner pointer and every rung `findIdsWithAdminRights` grants from it, while their grants on
    // the org's own lakes were expired underneath them. On a lake transferred away from its creator
    // that is worse than a no-op: ownership falls back to `createdByUserId`.
    await expect(
      revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'owner1' }, mockAdapters)
    ).rejects.toThrow(BadRequestError);

    expect(mockAdapters.db.organizations.removeMember).not.toHaveBeenCalled();
    expect(mockAdapters.db.users.removeGroupsFromUser).not.toHaveBeenCalled();
    expect(mockAdapters.db.dataLakeAccessGrants.upsertGrant).not.toHaveBeenCalled();
  });

  it('attributes a key-driven removal to the API KEY, keeping the human findable', async () => {
    // Without this the audit row records principalKind 'user' and the key id is lost, so a scripted
    // access change is indistinguishable from the admin clicking the button.
    mockAdapters.auditPrincipal = { principalKind: 'apiKey', principalId: 'key-7', onBehalfOfUserId: 'owner1' };
    mockAdapters.db.dataLakes.findByOrganizationId.mockResolvedValue([
      { id: 'lake1', organizationId: 'org1', createdByUserId: 'user1' },
    ]);

    await revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.lakeConfigChangeEvents.record).toHaveBeenCalledWith(
      expect.objectContaining({ principalKind: 'apiKey', principalId: 'key-7', onBehalfOfUserId: 'owner1' })
    );
  });

  it('should initialize userDetails if it is null', async () => {
    const orgWithoutUserDetails = {
      ...existingOrganization,
      userDetails: null,
    };

    mockAdapters.db.organizations.findById.mockResolvedValue(orgWithoutUserDetails);

    const revokeParams = {
      id: 'org1',
      userId: 'user1',
    };

    const { organization: result } = await revokeAccess(mockOwnerUser as IUserDocument, revokeParams, mockAdapters);

    expect(result).toEqual(
      expect.objectContaining({
        userDetails: [],
        users: [secondUser],
      })
    );
  });

  it('clears the removed user organizationId when it pointed at this org (stale-org billing fix)', async () => {
    mockAdapters.db.users.findById.mockResolvedValue({ id: 'user1', organizationId: 'org1' });

    await revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.users.findById).toHaveBeenCalledWith('user1');
    expect(mockAdapters.db.users.update).toHaveBeenCalledWith({ id: 'user1', organizationId: null });
  });

  it("cancels the removed user's pending named invites to this organization only", async () => {
    mockAdapters.db.users.findById.mockResolvedValue({ id: 'user1', email: 'Member@Example.com' });
    mockAdapters.db.invites.findAllByDocumentId.mockResolvedValue([
      { id: 'own', type: InviteType.Organization, recipients: { pending: [' member@example.com'] } },
      { id: 'other', type: InviteType.Organization, recipients: { pending: ['someone@example.com'] } },
      { id: 'group', type: InviteType.Group, recipients: { pending: ['member@example.com'] } },
    ]);

    await revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.invites.findAllByDocumentId).toHaveBeenCalledWith('org1');
    expect(mockAdapters.db.invites.cancelPendingRecipient).toHaveBeenCalledExactlyOnceWith('own', 'member@example.com');
  });

  it('clears the pointer when the route id is spelled differently from the stored id', async () => {
    mockAdapters.db.users.findById.mockResolvedValue({ id: 'user1', organizationId: 'org1' });

    await revokeAccess(mockOwnerUser as IUserDocument, { id: 'ORG1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.users.update).toHaveBeenCalledWith({ id: 'user1', organizationId: null });
  });

  it('leaves the removed user organizationId alone when it points at a different org', async () => {
    mockAdapters.db.users.findById.mockResolvedValue({ id: 'user1', organizationId: 'other-org' });

    await revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.users.update).not.toHaveBeenCalled();
  });

  it("deletes the removed member's roles on the organization's artifacts", async () => {
    await revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.orgArtifactRoles.deleteForDepartedMember).toHaveBeenCalledWith('org1', 'user1');
  });

  it("passes the removed member's org-namespace pages to the billing owner", async () => {
    await revokeAccess(mockOwnerUser as IUserDocument, { id: 'org1', userId: 'user1' }, mockAdapters);

    expect(mockAdapters.db.publishedArtifacts.transferOrgTierOwnership).toHaveBeenCalledWith('org1', 'user1', 'owner1');
  });

  it('passes the pages to a named successor who is a current member, and reports how many moved', async () => {
    mockAdapters.db.publishedArtifacts.transferOrgTierOwnership.mockResolvedValue(3);

    const result = await revokeAccess(
      mockOwnerUser as IUserDocument,
      { id: 'org1', userId: 'user1', pageSuccessorUserId: 'user2' },
      mockAdapters
    );

    expect(mockAdapters.db.publishedArtifacts.transferOrgTierOwnership).toHaveBeenCalledWith('org1', 'user1', 'user2');
    expect(result.transferredPageCount).toBe(3);
  });

  it.each([
    ['a non-member', 'stranger'],
    ['the removed member', 'user1'],
  ])('falls back to the billing owner when the named successor is %s', async (_label, successor) => {
    await revokeAccess(
      mockOwnerUser as IUserDocument,
      { id: 'org1', userId: 'user1', pageSuccessorUserId: successor },
      mockAdapters
    );

    expect(mockAdapters.db.publishedArtifacts.transferOrgTierOwnership).toHaveBeenCalledWith('org1', 'user1', 'owner1');
  });

  it('falls back to the billing owner when the named successor holds a roster row with no membership permission', async () => {
    mockAdapters.db.organizations.findById.mockResolvedValue({
      ...existingOrganization,
      users: [userToRevoke, { ...secondUser, permissions: [] }],
    });

    await revokeAccess(
      mockOwnerUser as IUserDocument,
      { id: 'org1', userId: 'user1', pageSuccessorUserId: 'user2' },
      mockAdapters
    );

    expect(mockAdapters.db.publishedArtifacts.transferOrgTierOwnership).toHaveBeenCalledWith('org1', 'user1', 'owner1');
  });

  it('should validate and secure parameters', async () => {
    const revokeParams = {
      id: 'org1',
      userId: 'user1',
      // @ts-ignore - Adding extra parameters to test parameter validation
      extraParam: 'should be ignored',
    };

    await revokeAccess(mockOwnerUser as IUserDocument, revokeParams, mockAdapters);

    expect(mockAdapters.db.organizations.findById).toHaveBeenCalledWith('org1');

    expect(mockAdapters.db.organizations.removeMember).toHaveBeenCalledWith('org1', 'user1', { block: true });
  });
});
