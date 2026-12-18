/**
 * /api/v1/data-lakes/{id}/follow - follow or unfollow a public lake.
 *
 *   POST   - follow (`followDataLakeContract`)
 *   DELETE - unfollow (`unfollowDataLakeContract`)
 *
 * Public twins of POST/DELETE /api/data-lakes/:id/follow, on the same lakeFollow helpers. Member
 * scoped like the rest of /api/v1, so a lake the caller cannot read is the same 404 as an unknown id.
 */
import { followDataLakeContract, unfollowDataLakeContract } from '@bike4mind/common';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { resolveUserRateLimitPerMin } from '@bike4mind/server-utils/utils/userRateTier';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { followLake, unfollowLake } from '@server/dataLakes/lakeFollow';

const followRateLimit = () =>
  rateLimit({
    limit: req => resolveUserRateLimitPerMin(req.user, req),
    windowMs: 60 * 1000,
    bucket: '/api/v1/data-lakes/[id]/follow',
  });

const followRouter = nextRouteForContract(followDataLakeContract, { rateLimit: followRateLimit() })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req, res) => {
    const lakeId = await followLake(req.validatedParams.id, await toMemberAccessContext(req));
    return res.json({ lake_id: lakeId, followed: true });
  });

const unfollowRouter = nextRouteForContract(unfollowDataLakeContract, { rateLimit: followRateLimit() })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .delete(async (req, res) => {
    const lakeId = req.validatedParams.id;
    await unfollowLake(req.user.id, lakeId);
    return res.json({ lake_id: lakeId, followed: false });
  });

export default dispatchByMethod({ POST: followRouter, DELETE: unfollowRouter });

export const config = {
  api: { externalResolver: true },
};
