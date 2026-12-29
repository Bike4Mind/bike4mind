// PATCH  /api/organizations/:id/roles/:roleId - edit a custom role; holders' access follows on their next request.
// DELETE /api/organizations/:id/roles/:roleId - delete a custom role nobody holds.
// Both need `manageRoles` and every permission the role has or is given (organizationService enforces it).

import { orgCustomRoleInputSchema, orgRolesView } from '@bike4mind/common';
import { organizationService } from '@bike4mind/services';
import { organizationRepository } from '@bike4mind/database/infra';
import { withTransaction } from '@bike4mind/database';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';

type Query = { id?: string; roleId?: string };

const db = { organizations: organizationRepository };

const readParams = ({ id, roleId }: Query) => {
  if (typeof id !== 'string' || !id || typeof roleId !== 'string' || !roleId) {
    throw new BadRequestError('Invalid organization or role id');
  }
  return { organizationId: id, roleId };
};

const updateRole = asyncHandler<{}, unknown, unknown, Query>(async (req, res) => {
  const params = readParams(req.query);
  const input = orgCustomRoleInputSchema.partial().parse(req.body);

  // The audit write is strict, so it joins the transaction: a failed audit rolls the edit back.
  const { organization } = await withTransaction(async () => {
    const result = await organizationService.updateCustomRole(req.user!, { ...input, ...params }, { db });
    if (!result.changed) return result;
    const { previousRole, role } = result;
    await recordAdminActionFromRequest(
      req,
      {
        action: 'org.role.updated',
        actorScope: 'organization',
        target: { kind: 'organization', id: params.organizationId, displayName: result.organization.name },
        summary: `updated the organization role ${role.name}`,
        changes: (['name', 'description', 'permissions'] as const)
          .filter(field => String(previousRole[field]) !== String(role[field]))
          .map(field => ({ field, before: previousRole[field], after: role[field] })),
        details: {
          roleId: role.id,
          roleName: role.name,
          affectedMembers: result.holderCount,
          organizationName: result.organization.name,
        },
      },
      { strictOrganizationEvent: true }
    );
    return result;
  });

  return res.json(orgRolesView(organization));
});

const deleteRole = asyncHandler<{}, unknown, unknown, Query>(async (req, res) => {
  const params = readParams(req.query);

  const { organization } = await withTransaction(async () => {
    const result = await organizationService.deleteCustomRole(req.user!, params, { db });
    const { id, name, permissions } = result.role;
    await recordAdminActionFromRequest(
      req,
      {
        action: 'org.role.deleted',
        actorScope: 'organization',
        target: { kind: 'organization', id: params.organizationId, displayName: result.organization.name },
        summary: `deleted the organization role ${name}`,
        changes: [{ field: 'permissions', before: [...permissions], after: [] }],
        details: { roleId: id, roleName: name, organizationName: result.organization.name },
      },
      { strictOrganizationEvent: true }
    );
    return result;
  });

  return res.json(orgRolesView(organization));
});

const handler = baseApi({ auth: 'jwtOnly' }).patch(updateRole).delete(deleteRole);

export const config = { api: { externalResolver: true } };

export default handler;
