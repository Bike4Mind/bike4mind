// GET /api/organizations/:id/spaces - the Spaces whose parent is this organization (read-only).
// Org `manageMembers` permission, or platform admin; session routes, not public API contract.

import { orgDomainClaimRepository, spaceRepository, userRepository } from '@bike4mind/database';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import {
  ORG_SPACES_LIMIT,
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
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const organization = await loadOrgForSpacesAdmin(req.user!, orgSpacesPathId(req.query.id, 'organization id'));
      const orgMemberIds = orgMemberIdSet(organization);

      const found = await spaceRepository.listLiveByParentOrganization(organization.id, {
        sortByName: true,
        limit: ORG_SPACES_LIMIT + 1,
      });
      const truncated = found.length > ORG_SPACES_LIMIT;
      const spaces = found.slice(0, ORG_SPACES_LIMIT);

      const ownerIds = [...new Set(spaces.map(space => space.ownerUserId))];
      const [owners, domainCounts] = await Promise.all([
        userRepository.findByIds(ownerIds),
        Promise.all(spaces.map(space => orgDomainClaimRepository.countBySpace(space.id))),
      ]);

      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json({
        spaces: spaces.map((space, index) => {
          const { members: _members, ...view } = toOrgSpaceView(space, owners, orgMemberIds);
          return { ...view, domainCount: domainCounts[index] };
        }),
        truncated,
      });
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
