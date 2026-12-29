import {
  canAssignOrgRole,
  canStepDownOrgRole,
  hasOrgPermission,
  IOrganizationDocument,
  IOrganizationRepository,
  isAssignableBuiltInOrgRole,
  IUserDocument,
  orgCustomRoleOf,
  orgHoldsMemberRow,
  organizationMemberRole,
  type OrgRoleRef,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError, secureParameters } from '@bike4mind/utils';
import { z } from 'zod';

const setOrganizationMemberRoleSchema = z.object({
  organizationId: z.string().min(1),
  userId: z.string().min(1),
  /** An assignable built-in role, or the id of one of the organization's custom roles. */
  role: z.string().min(1).max(64),
});

type SetOrganizationMemberRoleParameters = z.infer<typeof setOrganizationMemberRoleSchema>;

interface SetOrganizationMemberRoleAdapters {
  db: {
    organizations: Pick<IOrganizationRepository, 'findById' | 'setMemberRole'>;
  };
}

/** A role as it stood at the change. For a built-in both are its key; a custom role has its id and its name. */
export type OrgRoleSnapshot = { ref: string; name: string };

export type OrganizationMemberRoleChange = {
  organization: IOrganizationDocument;
  previousRole: OrgRoleSnapshot;
  role: OrgRoleSnapshot;
  /** False when the member already held the role; nothing was written. */
  changed: boolean;
};

const roleHeldBy = (organization: IOrganizationDocument, userId: string): OrgRoleSnapshot | null => {
  const role = organizationMemberRole(organization, userId);
  if (role === null) return null;
  if (role !== 'custom') return { ref: role, name: role };
  const customRole = orgCustomRoleOf(organization, userId);
  return customRole && { ref: customRole.id, name: customRole.name };
};

const roleReferredToBy = (organization: IOrganizationDocument, role: OrgRoleRef): OrgRoleSnapshot | null => {
  if (isAssignableBuiltInOrgRole(role)) return { ref: role, name: role };
  const customRole = (organization.customRoles ?? []).find(({ id }) => id === role);
  return customRole ? { ref: customRole.id, name: customRole.name } : null;
};

const NOT_A_MEMBER = 'Only a member of the organization can be given a role';

/**
 * Give one member of an organization one role, built-in or custom. Who may assign what is `canAssignOrgRole`,
 * plus every role holder may step down to Member themselves (`canStepDownOrgRole`); Owner moves only
 * through `transferOwnership`.
 *
 * A caller with neither `manageMembers` nor `manageRoles`, who is not stepping down, gets the same
 * NotFoundError as a missing org (matches the org routes' `verifyOrgPermission`); one who holds either but
 * may not make this particular change gets a ForbiddenError. Every role above Member needs a roster row that confers membership.
 */
export async function setOrganizationMemberRole(
  user: IUserDocument,
  parameters: SetOrganizationMemberRoleParameters,
  adapters: SetOrganizationMemberRoleAdapters
): Promise<OrganizationMemberRoleChange> {
  const { organizationId, userId, role: roleRef } = secureParameters(parameters, setOrganizationMemberRoleSchema);
  const { organizations } = adapters.db;

  const organization = await organizations.findById(organizationId);
  if (!organization) throw new NotFoundError('Organization not found');
  const steppingDown = userId === user.id && roleRef === 'member' && canStepDownOrgRole(organization, user.id);
  if (
    !steppingDown &&
    !hasOrgPermission(user, organization, 'manageMembers') &&
    !hasOrgPermission(user, organization, 'manageRoles')
  ) {
    throw new NotFoundError('Organization not found');
  }
  if (organization.personal) throw new BadRequestError('A personal organization has no roles to assign');
  if (userId === organization.userId) {
    throw new BadRequestError("The owner's role changes only by transferring ownership");
  }

  const role = roleReferredToBy(organization, roleRef);
  if (!role) throw new BadRequestError('That role no longer exists');
  const previousRole = roleHeldBy(organization, userId);
  if (previousRole === null) throw new BadRequestError(NOT_A_MEMBER);
  if (!steppingDown && !canAssignOrgRole(user, organization, userId, role.ref)) {
    throw new ForbiddenError('You cannot give this member that role');
  }
  if (previousRole.ref === role.ref) return { organization, previousRole, role, changed: false };

  if (role.ref !== 'member' && !orgHoldsMemberRow(organization, userId)) throw new BadRequestError(NOT_A_MEMBER);
  // False when the row vanished between the read and the write (a concurrent removal).
  if (!(await organizations.setMemberRole(organizationId, userId, role.ref))) {
    throw new BadRequestError(NOT_A_MEMBER);
  }

  const updated = await organizations.findById(organizationId);
  if (!updated) throw new NotFoundError('Organization not found');

  return { organization: updated, previousRole, role, changed: true };
}
