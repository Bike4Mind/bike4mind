// GET  /api/organizations/:id/roles - the team's roles: how many people hold each, and what the custom ones allow.
// POST /api/organizations/:id/roles - create a custom role ({ name, description?, permissions }).
// Both need `manageRoles`; organizationService's custom-role functions enforce who may give out what.

import { orgCustomRoleInputSchema, orgRolesView } from '@bike4mind/common';
import { organizationService } from '@bike4mind/services';
import { organizationRepository } from '@bike4mind/database/infra';
import { withTransaction } from '@bike4mind/database';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';

type Query = { id?: string };

const db = { organizations: organizationRepository };

const readOrganizationId = (query: Query): string => {
  if (typeof query.id !== 'string' || !query.id) throw new BadRequestError('Invalid organization id');
  return query.id;
};

const listRoles = asyncHandler<{}, unknown, unknown, Query>(async (req, res) => {
  const organization = await organizationService.getOrganizationToManageRoles(
    req.user!,
    readOrganizationId(req.query),
    { db }
  );
  return res.json(orgRolesView(organization));
});

const createRole = asyncHandler<{}, unknown, unknown, Query>(async (req, res) => {
  const organizationId = readOrganizationId(req.query);
  const input = orgCustomRoleInputSchema.parse(req.body);

  // The audit write is strict, so it joins the transaction: a failed audit rolls the role back.
  const { organization } = await withTransaction(async () => {
    const result = await organizationService.createCustomRole(req.user!, { ...input, organizationId }, { db });
    const { id, name, permissions } = result.role;
    await recordAdminActionFromRequest(
      req,
      {
        action: 'org.role.created',
        actorScope: 'organization',
        target: { kind: 'organization', id: organizationId, displayName: result.organization.name },
        summary: `created the organization role ${name}`,
        changes: [{ field: 'permissions', before: [], after: permissions }],
        details: { roleId: id, roleName: name, organizationName: result.organization.name },
      },
      { strictOrganizationEvent: true }
    );
    return result;
  });

  return res.status(201).json(orgRolesView(organization));
});

// First-party only (`jwtOnly`), like the member role route.
const handler = baseApi({ auth: 'jwtOnly' }).get(listRoles).post(createRole);

export const config = { api: { externalResolver: true } };

export default handler;
