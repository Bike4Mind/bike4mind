// PUT /api/organizations/:id/publishers
// Set who may publish as the org besides its owner (stored as publisherUserIds). Billing owner or
// platform admin only - a manager cannot grant it.

import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { organizationRepository } from '@bike4mind/database/infra';
import { withTransaction } from '@bike4mind/database';
import { isOrgOwnerOrPlatformAdmin, orgAclRowConfersMembership } from '@bike4mind/common';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { z } from 'zod';

const bodySchema = z.object({ publisherUserIds: z.array(z.string().min(1)).max(50) });

const handler = baseApi({ auth: 'jwtOnly' }).put(
  asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
    const organizationId = req.query.id;
    if (!organizationId) throw new BadRequestError('Organization id is required');

    // ZodError propagates to the central errorHandler (422 via formatZodError).
    const parsed = bodySchema.parse(req.body);

    // One transaction from read to write, as admins.ts: a concurrent roster change must force a retry.
    const { organization, publisherUserIds } = await withTransaction(async () => {
      const organization = await organizationRepository.findById(organizationId);
      if (!organization) throw new NotFoundError('Organization not found');

      if (!isOrgOwnerOrPlatformAdmin(req.user!, organization)) {
        throw new ForbiddenError('Only the billing owner or a platform admin can set official publishers');
      }
      if (organization.officialPublishing?.enabled !== true) {
        throw new BadRequestError('Official publishing is off for this team.');
      }

      // The owner publishes implicitly, so listing them would only outlive a later transfer.
      const publisherUserIds = [...new Set(parsed.publisherUserIds)].filter(userId => userId !== organization.userId);

      // Same membership rule as admins.ts: new appointments need a row that confers membership; ids
      // already on the list are grandfathered while they remain on the roster.
      const memberIds = new Set(
        organization.users.filter(member => orgAclRowConfersMembership(member)).map(member => member.userId)
      );
      const rosterUserIds = new Set(organization.users.map(member => member.userId));
      const sittingPublisherIds = new Set(organization.publisherUserIds ?? []);
      const notMembers = publisherUserIds.filter(
        userId => !memberIds.has(userId) && !(sittingPublisherIds.has(userId) && rosterUserIds.has(userId))
      );
      if (notMembers.length > 0) {
        throw new BadRequestError(`Not organization members with read access: ${notMembers.join(', ')}`);
      }

      await organizationRepository.update({ id: organizationId, publisherUserIds });
      return { organization, publisherUserIds };
    });

    // Best-effort (the writer swallows its own errors), so it never fails the committed change.
    await recordAdminActionFromRequest(req, {
      action: 'org.publishers.updated',
      actorScope: 'organization',
      target: { kind: 'organization', id: organizationId, displayName: organization.name },
      summary: `set ${publisherUserIds.length} official publishers`,
      changes: [{ field: 'publisherUserIds', before: organization.publisherUserIds ?? [], after: publisherUserIds }],
    });

    return res.status(200).json({ publisherUserIds });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
