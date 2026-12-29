/**
 * POST /api/v1/published-pages/uploads/{draft_id}/finalize - step 3 of publishing a bundle: verify the
 * uploaded files, validate index.html and promote the draft to the live page.
 */

import { finalizePublishedPageContract } from '@bike4mind/common';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
import { finalizeBundle } from '@server/services/publish/publishBundle';
import { buildPublishFileSourceResolver } from '@server/services/publish/resolvePublishFileSource';
import { getPublishedPage } from '@server/services/publish/managePublishedPages';
import { toBundlePublisher, withStatusMap, declaredStatuses } from '@server/publish/v1PublishedPageRoute';
import { toPublishedPageResource } from '@server/publish/publishedPageResource';
import { publicationCredential } from '@server/publish/publicationCredential';

export default nextRouteForContract(finalizePublishedPageContract, {
  rateLimit: perUserRateLimit('POST /api/v1/published-pages/uploads/[draft_id]/finalize'),
}).post(async (req, res) => {
  await assertOutboundActionAllowed(req.user, req);

  const page = await withStatusMap(
    async () => {
      const published = await finalizeBundle({
        user: toBundlePublisher(req.user),
        logger: req.logger,
        draftId: req.validatedParams.draft_id,
        resolveFileSource: buildPublishFileSourceResolver(req),
        credential: publicationCredential(req),
      });
      return getPublishedPage({ user: req.user, publicId: published.publicId });
    },
    declaredStatuses([404, 409, 422, 429])
  );

  // An overwrite keeps the row's createdAt, so only a first publish was created by this write.
  const { createdAt, publishedAt } = page.artifact;
  if (createdAt && publishedAt && createdAt >= publishedAt) await recordRequestFeatureUsed(req, 'artifact_published');
  return res.status(200).json(toPublishedPageResource(page.artifact));
});

export const config = {
  api: {
    externalResolver: true,
  },
};
