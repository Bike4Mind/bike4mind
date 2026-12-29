import {
  canManageOrgCustomRole,
  ConflictError,
  customRolePermissions,
  hasTeamOrgPermission,
  isOrgRoleNameTaken,
  ORG_CUSTOM_ROLE_LIMIT,
  ORG_PERMISSIONS,
  orgCustomRoleHolderIds,
  orgCustomRoleInputSchema,
  type IOrganizationDocument,
  type IOrganizationRepository,
  type IUserDocument,
  type OrgCustomRole,
  type OrgPermission,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError, secureParameters } from '@bike4mind/utils';
import { randomUUID } from 'crypto';
import { z } from 'zod';

/**
 * Create, edit and delete a team's custom roles. All three need `manageRoles`, and every permission the
 * role has or is being given (canManageOrgCustomRole). Assigning one is setOrganizationMemberRole.
 *
 * Callers run these in withTransaction: the name and holder checks read the organization, and a concurrent
 * write to it must force a retry.
 */
interface CustomRoleAdapters {
  db: {
    organizations: Pick<
      IOrganizationRepository,
      'findById' | 'addCustomRole' | 'updateCustomRole' | 'deleteCustomRole'
    >;
  };
}

const CANNOT_GRANT = "You can't give out a permission you don't have.";
const NAME_TAKEN = 'This team already has a role with that name.';
const ROLE_NOT_FOUND = 'Role not found';

const createSchema = orgCustomRoleInputSchema.extend({ organizationId: z.string().min(1) });
const updateSchema = orgCustomRoleInputSchema
  .partial()
  .extend({ organizationId: z.string().min(1), roleId: z.string().min(1) });
const deleteSchema = z.object({ organizationId: z.string().min(1), roleId: z.string().min(1) });

/** An organization whose roles this user may manage; anyone else gets a missing organization's answer. */
export const getOrganizationToManageRoles = async (
  user: IUserDocument,
  organizationId: string,
  { db }: { db: { organizations: Pick<IOrganizationRepository, 'findById'> } }
): Promise<IOrganizationDocument> => {
  const organization = await db.organizations.findById(organizationId);
  if (!organization || !hasTeamOrgPermission(user, organization, 'manageRoles')) {
    throw new NotFoundError('Organization not found');
  }
  if (organization.personal) throw new BadRequestError('A personal organization has no roles');
  return organization;
};

const findEditableRole = (user: IUserDocument, organization: IOrganizationDocument, roleId: string): OrgCustomRole => {
  const role = (organization.customRoles ?? []).find(({ id }) => id === roleId);
  if (!role) throw new NotFoundError(ROLE_NOT_FOUND);
  if (!canManageOrgCustomRole(user, organization, role)) {
    throw new ForbiddenError("You can't change a role that has a permission you don't have.");
  }
  return role;
};

/** Stored once each, in the order the permissions are defined. */
const orderedPermissions = (permissions: readonly OrgPermission[]): OrgPermission[] =>
  ORG_PERMISSIONS.filter(permission => permissions.includes(permission));

export type CustomRoleChange = { organization: IOrganizationDocument; role: OrgCustomRole };

const reload = async (organizationId: string, { db }: CustomRoleAdapters): Promise<IOrganizationDocument> => {
  const organization = await db.organizations.findById(organizationId);
  if (!organization) throw new NotFoundError('Organization not found');
  return organization;
};

export async function createCustomRole(
  user: IUserDocument,
  parameters: z.input<typeof createSchema>,
  adapters: CustomRoleAdapters
): Promise<CustomRoleChange> {
  const { organizationId, name, description, permissions } = secureParameters(parameters, createSchema);
  const organization = await getOrganizationToManageRoles(user, organizationId, adapters);

  if (!canManageOrgCustomRole(user, organization, { permissions })) throw new ForbiddenError(CANNOT_GRANT);
  if (isOrgRoleNameTaken(organization.customRoles, name)) throw new ConflictError(NAME_TAKEN);

  const role: OrgCustomRole = {
    id: randomUUID(),
    name,
    description: description ?? '',
    permissions: orderedPermissions(permissions),
    memberUserIds: [],
  };
  if (!(await adapters.db.organizations.addCustomRole(organizationId, role))) {
    throw new BadRequestError(
      `This team has ${ORG_CUSTOM_ROLE_LIMIT} custom roles, the most allowed. Delete one to add another.`
    );
  }
  return { organization: await reload(organizationId, adapters), role };
}

export type CustomRoleUpdate = CustomRoleChange & {
  previousRole: OrgCustomRole;
  /** False when nothing differed; nothing was written. */
  changed: boolean;
  /** People whose access follows the role. */
  holderCount: number;
};

export async function updateCustomRole(
  user: IUserDocument,
  parameters: z.input<typeof updateSchema>,
  adapters: CustomRoleAdapters
): Promise<CustomRoleUpdate> {
  const { organizationId, roleId, name, description, permissions } = secureParameters(parameters, updateSchema);
  const organization = await getOrganizationToManageRoles(user, organizationId, adapters);

  const stored = findEditableRole(user, organization, roleId);
  if (permissions && !canManageOrgCustomRole(user, organization, { permissions })) {
    throw new ForbiddenError(CANNOT_GRANT);
  }
  if (name !== undefined && isOrgRoleNameTaken(organization.customRoles, name, roleId)) {
    throw new ConflictError(NAME_TAKEN);
  }

  // Copied field by field: `stored` is a live subdocument on the server.
  const previousRole: OrgCustomRole = {
    id: stored.id,
    name: stored.name,
    description: stored.description,
    permissions: customRolePermissions(stored),
    memberUserIds: [...stored.memberUserIds],
  };
  const role: OrgCustomRole = {
    ...previousRole,
    name: name ?? previousRole.name,
    description: description ?? previousRole.description,
    permissions: permissions ? orderedPermissions(permissions) : previousRole.permissions,
  };
  const holderCount = orgCustomRoleHolderIds(organization, roleId).length;
  const changed =
    role.name !== previousRole.name ||
    role.description !== previousRole.description ||
    role.permissions.join() !== previousRole.permissions.join();
  if (!changed) return { organization, role, previousRole, changed, holderCount };

  if (!(await adapters.db.organizations.updateCustomRole(organizationId, role))) {
    throw new NotFoundError(ROLE_NOT_FOUND);
  }
  return { organization: await reload(organizationId, adapters), role, previousRole, changed, holderCount };
}

export async function deleteCustomRole(
  user: IUserDocument,
  parameters: z.input<typeof deleteSchema>,
  adapters: CustomRoleAdapters
): Promise<CustomRoleChange> {
  const { organizationId, roleId } = secureParameters(parameters, deleteSchema);
  const organization = await getOrganizationToManageRoles(user, organizationId, adapters);

  const role = findEditableRole(user, organization, roleId);
  // The repository repeats the holder check in the write, so a role assigned meanwhile is not deleted.
  if (
    orgCustomRoleHolderIds(organization, roleId).length > 0 ||
    !(await adapters.db.organizations.deleteCustomRole(organizationId, roleId))
  ) {
    throw new ConflictError('Someone holds this role. Give them another role before deleting it.');
  }
  return { organization: await reload(organizationId, adapters), role };
}
