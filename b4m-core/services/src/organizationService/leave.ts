import { z } from 'zod';
import {
  BadRequestError,
  IGroupRepository,
  IOrganizationRepository,
  IUserDocument,
  IUserRepository,
  NotFoundError,
  secureParameters,
} from '@bike4mind/common';
import { purgeOrgMembershipArtifacts, type PurgeOrgMembershipAdapters } from './purgeOrgMembership';

const organizationLeaveSchema = z.object({
  id: z.string(),
});

type OrganizationLeaveParameters = z.infer<typeof organizationLeaveSchema>;

interface OrganizationLeaveAdapters extends PurgeOrgMembershipAdapters {
  db: PurgeOrgMembershipAdapters['db'] & {
    organizations: IOrganizationRepository;
    users: Pick<IUserRepository, 'clearPayerForOrganization' | 'removeGroupsFromUser'>;
    groups: Pick<IGroupRepository, 'findByOrganization'>;
  };
}

/**
 * Leaves an organization
 *
 * @param user - The user to leave the organization
 * @param parameters - The parameters for the leave operation
 * @param adapters - The adapters for the database operations
 * @returns The organization after leaving
 */
export const leave = async (
  user: IUserDocument,
  parameters: OrganizationLeaveParameters,
  adapters: OrganizationLeaveAdapters
) => {
  const { id } = secureParameters(parameters, organizationLeaveSchema);

  const organization = await adapters.db.organizations.shareable.findAccessibleById(user, id);
  if (!organization) throw new NotFoundError(`Organization not found for id: ${id}`);
  if (organization.userId === user.id) throw new BadRequestError('Cannot leave your own organization');

  organization.users = organization.users.filter(u => u.userId !== user.id);
  organization.userDetails = organization.userDetails?.filter(u => u.id !== user.id) ?? [];

  // Strip this org's group ids from the departing user, end their data-lake access on this org's
  // lakes, and drop them from adminUserIds (persisted by removeMember just below). None of
  // `user.groups[]`, the grant rows or `adminUserIds` carries an org qualifier, so leaving must clear them or the user keeps group-shared data access, direct
  // lake access and org-admin authority. Idempotent, so safe under a withTransaction retry.
  // Self-service, so the departing member is themselves the attributed principal - and the org's
  // own owner can never reach here, since leaving your own organization is refused above.
  const purged = await purgeOrgMembershipArtifacts(user.id, organization, { userId: user.id }, adapters);
  organization.adminUserIds = purged.adminUserIds;
  organization.billingManagerUserIds = purged.billingManagerUserIds;
  organization.publisherUserIds = purged.publisherUserIds;

  await adapters.db.organizations.removeMember(organization.id, user.id);

  await adapters.db.users.clearPayerForOrganization(user.id, organization.id);

  return organization;
};
