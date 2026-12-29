// PUT /api/organizations/:id/admins
// Set the org's managers (stored as adminUserIds). Needs `manageRoles`, plus the right to change each
// person added or removed; a Co-owner must be changed through the member role route.

import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { organizationRepository } from '@bike4mind/database/infra';
import { withTransaction } from '@bike4mind/database';
import {
  canAssignOrgRole,
  canChangeOrgRoleHolder,
  hasOrgPermission,
  isOrgOwnerOrPlatformAdmin,
  listedOrgRole,
  orgAclRowConfersMembership,
  orgCustomRoleOf,
  withoutOrgCustomRoleHolders,
} from '@bike4mind/common';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { z } from 'zod';

const bodySchema = z.object({ adminUserIds: z.array(z.string().min(1)).max(50) });

const handler = baseApi().put(
  asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
    const organizationId = req.query.id;
    if (!organizationId) throw new BadRequestError('Organization id is required');

    // ZodError propagates to the central errorHandler (422 via formatZodError). No hand-rolled 400.
    const parsed = bodySchema.parse(req.body);
    const adminUserIds = [...new Set(parsed.adminUserIds)];

    // One transaction from read to write: the billing list is rewritten from this read, so a concurrent
    // role change must force a retry rather than be overwritten.
    const { organization, billingManagerUserIds, leftCustomRoles, updated } = await withTransaction(async () => {
      const organization = await organizationRepository.findById(organizationId);
      if (!organization) throw new NotFoundError('Organization not found');

      const actor = req.user!;
      if (!hasOrgPermission(actor, organization, 'manageRoles')) {
        throw new ForbiddenError('You do not have permission to set organization managers');
      }

      // An appointed admin must be a member of the org - don't reference outsiders. Membership means
      // an ACL row that actually CONFERS it, not merely a row that exists: checking `userId` alone
      // admitted a row carrying no permissions, which `findMembershipOrgIds` then refused to count as
      // membership, so the appointment silently created a principal that held admin rights over the
      // org while the org was unselectable in their own account switcher (#2005). Same predicate as
      // the read gate, from the shared constant, so the two cannot drift apart again.
      const memberIds = new Set(
        organization.users.filter(member => orgAclRowConfersMembership(member)).map(member => member.userId)
      );

      // The membership requirement binds the appointments this call ADDS. Because the endpoint is a
      // full replace, every sitting admin is resent on every save, so validating the whole set would
      // let one row appointed before this check existed block every later edit of the roster until the
      // operator de-appointed them - a stricter rule turning into a retroactive revocation. Resends of
      // an existing appointment are grandfathered instead; that mints no new principal, and it agrees
      // with the read side, which still serves such an admin. Roster membership itself is NOT waived:
      // a grandfathered id must still hold a users[] row, so removal from the org still ejects them.
      const rosterUserIds = new Set(organization.users.map(member => member.userId));
      const sittingAdminIds = new Set(organization.adminUserIds ?? []);
      const notMembers = adminUserIds.filter(
        userId => !memberIds.has(userId) && !(sittingAdminIds.has(userId) && rosterUserIds.has(userId))
      );
      if (notMembers.length > 0) {
        throw new BadRequestError(`Not organization members with read access: ${notMembers.join(', ')}`);
      }

      // This list replaces the Managers only, so moving a Co-owner through it would leave them on both.
      if (adminUserIds.some(userId => listedOrgRole(organization, userId) === 'coOwner')) {
        throw new BadRequestError('A co-owner cannot also be a manager. Change their role from the Members tab.');
      }

      if (!isOrgOwnerOrPlatformAdmin(actor, organization)) {
        const added = adminUserIds.filter(userId => !sittingAdminIds.has(userId));
        const removed = [...sittingAdminIds].filter(userId => !adminUserIds.includes(userId));
        if (
          !added.every(userId => canAssignOrgRole(actor, organization, userId, 'manager')) ||
          !removed.every(userId => canChangeOrgRoleHolder(actor, organization, userId))
        ) {
          throw new ForbiddenError('You cannot change the role of one of these members');
        }
      }

      // Keep in sync with OrganizationRepository.setMemberRole, which also keeps the role lists disjoint.
      // A user holds one role: appointing a billing manager, or a custom role's holder, takes them off it.
      const appointed = new Set(adminUserIds);
      const billingManagerUserIds = (organization.billingManagerUserIds ?? []).filter(userId => !appointed.has(userId));
      const leftCustomRoles = adminUserIds.flatMap(userId => {
        const role = orgCustomRoleOf(organization, userId);
        return role ? [{ userId, role: role.name }] : [];
      });
      const customRoles = withoutOrgCustomRoleHolders(organization.customRoles, adminUserIds);
      const updated = await organizationRepository.update({
        id: organizationId,
        adminUserIds,
        billingManagerUserIds,
        ...(customRoles.length > 0 && { customRoles }),
      });
      return { organization, billingManagerUserIds, leftCustomRoles, updated };
    });

    // "Who appointed the person who can reach confidential groups" - the same legal question the
    // group-type grant audit answers, one link up the chain. Best-effort (the writer swallows
    // its own errors), so it never fails the already-committed change.
    await recordAdminActionFromRequest(req, {
      action: 'org.admins.updated',
      actorScope: 'organization',
      target: { kind: 'organization', id: organizationId, displayName: organization.name },
      summary: `set ${adminUserIds.length} organization managers`,
      changes: [
        { field: 'adminUserIds', before: organization.adminUserIds ?? [], after: adminUserIds },
        ...(billingManagerUserIds.length !== (organization.billingManagerUserIds ?? []).length
          ? [
              {
                field: 'billingManagerUserIds',
                before: organization.billingManagerUserIds ?? [],
                after: billingManagerUserIds,
              },
            ]
          : []),
        ...(leftCustomRoles.length > 0 ? [{ field: 'customRoles', before: leftCustomRoles, after: [] }] : []),
      ],
    });

    return res.status(200).json({ adminUserIds: updated?.adminUserIds ?? adminUserIds });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
