import { hasAdminPermission } from '@bike4mind/common';
import { organizationService } from '@bike4mind/services';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { refreshSeatEntitlements } from '@server/organizations/refreshSeatEntitlements';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { organizationRepository } from '@bike4mind/database/infra';
import { userRepository } from '@bike4mind/database/auth';
import { withTransaction } from '@bike4mind/database';
import { z } from 'zod';

const addUserToOrganizationSchema = z.object({
  userId: z.string(),
});

const handler = baseApi().post(
  asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
    const orgId = req.query.id;
    if (!orgId) throw new BadRequestError('Organization ID is required');

    // Full admins and orgs:manage delegates only, checked before any lookup: owners and managers add
    // people through invitations the person accepts. Same rule as POST /api/organizations/[id]/members.
    if (!hasAdminPermission(req.user, 'orgs:manage')) {
      throw new ForbiddenError('Members join an organization by accepting an invitation');
    }

    const validatedBody = addUserToOrganizationSchema.parse(req.body);

    const organization = await organizationRepository.findById(orgId);
    if (!organization) throw new NotFoundError('Organization not found');

    // Same roster-authority predicate addMember and revokeAccess use. This route used to check
    // owner-or-platform-admin inline, excluding the appointed manager that every other roster path
    // admits - so a manager could remove a member but not add one.
    if (!organizationService.canAdministerOrganization(req.user, organization)) {
      throw new ForbiddenError(
        'Only the billing owner, an organization manager, or an admin can add a user to the organization'
      );
    }

    await withTransaction(() =>
      organizationService.addMember(
        req.user,
        { organizationId: orgId, userId: validatedBody.userId },
        { db: { organizations: organizationRepository, users: userRepository }, logger: req.logger }
      )
    );

    await refreshSeatEntitlements(validatedBody.userId);

    return res.status(200).json({ message: 'User added to organization successfully' });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
