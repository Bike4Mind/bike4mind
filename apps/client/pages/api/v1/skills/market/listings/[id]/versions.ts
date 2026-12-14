/** POST /api/v1/skills/market/listings/{id}/versions - the public twin of POST /api/skills/market/[id]/versions. */
import { ConflictError, submitSkillMarketListingVersionContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { enforceSubmitRateLimits } from '@bike4mind/server-utils/skillMarket/market';
import { submitNewVersion } from '@server/skillMarket/author';
import { toPublicListing, toPublicVersion } from '@server/skillMarket/publicView';
import { requestExposureCeiling } from '@server/skills/exposureCeiling';

const handler = nextRouteForContract(submitSkillMarketListingVersionContract, {
  // Same buckets as the SPA route, so mixing the two cannot double the allowance.
  rateLimit: (req, res, next) => enforceSubmitRateLimits(req, res).then(() => next(), next),
}).post(async (req, res) => {
  let result;
  try {
    result = await submitNewVersion(
      req.user,
      req.validatedParams.id,
      { tags: req.validated.tags, fromSkillId: req.validated.from_skill_id, overwrite: req.validated.overwrite },
      req.logger,
      { exposureCeiling: requestExposureCeiling(req) }
    );
  } catch (error) {
    // The shared logic's 409 classifier is `code` (the SPA's spelling); v1 publishes it as `errorCode`.
    if (error instanceof ConflictError && typeof error.additionalInfo?.code === 'string') {
      throw new ConflictError(error.message, { errorCode: error.additionalInfo.code });
    }
    throw error;
  }
  return res.status(201).json({
    listing: toPublicListing(result.listing, { privileged: true }),
    version: toPublicVersion(result.version, { privileged: true }),
  });
});

export default handler;

export const config = {
  api: { externalResolver: true },
};
