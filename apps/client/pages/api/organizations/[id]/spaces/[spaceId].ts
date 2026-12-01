// GET /api/organizations/:id/spaces/:spaceId - one child Space: owner, members and domains (read-only).
// Same gate as the list. No invites or join links.

import { orgDomainClaimRepository, spaceRepository, userRepository } from '@bike4mind/database';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import {
  ORG_SPACES_RATE_LIMIT,
  loadOrgForSpacesAdmin,
  orgMemberIdSet,
  orgSpacesPathId,
} from '@server/spaces/orgSpaces';
import { toOrgSpaceView } from '@server/spaces/spaceAccess';

const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableSpaces'))
  .use(rateLimit(ORG_SPACES_RATE_LIMIT))
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string; spaceId?: string }>(async (req, res) => {
      const organization = await loadOrgForSpacesAdmin(req.user!, orgSpacesPathId(req.query.id, 'organization id'));
      const spaceId = orgSpacesPathId(req.query.spaceId, 'space id');

      const space = await spaceRepository.findLiveById(spaceId);
      if (!space || space.parentOrganizationId?.toString() !== organization.id) {
        throw new NotFoundError('Space not found');
      }

      const [users, claims] = await Promise.all([
        userRepository.findByIds([space.ownerUserId, ...space.members.map(member => member.userId)]),
        orgDomainClaimRepository.listBySpace(space.id),
      ]);
      const view = toOrgSpaceView(space, users, orgMemberIdSet(organization));

      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({
        space: {
          id: view.id,
          name: view.name,
          description: view.description,
          createdAt: view.createdAt,
          owner: view.owner,
          members: view.members,
        },
        domains: claims.map(claim => ({ id: claim.id, domain: claim.domain, status: claim.status })),
      });
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
