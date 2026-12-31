/** GET /api/v1/video-models - the video models this caller can use right now. */
import { listVideoModelsContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { getVideoModelAvailabilityDeps } from '@bike4mind/server-utils/generationJobs/modelAvailability';
import { listUsableVideoModels } from '@bike4mind/server-utils/videoGenerations/listUsableVideoModels';
import { filterAdmittedMediaModels } from '@bike4mind/server-utils/billing/assertMediaModelAdmission';
import { resolveMediaBillingOrgId } from '@server/billing/resolveMediaBillingOrgId';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';

const handler = nextRouteForContract(listVideoModelsContract, {
  exemptReadsFromDailyRateLimit: true,
  rateLimit: perUserRateLimit('GET /api/v1/video-models'),
}).get(async (req, res) =>
  res.json({
    models: await filterAdmittedMediaModels(
      req.user,
      await listUsableVideoModels(req.user.id, getVideoModelAvailabilityDeps()),
      await resolveMediaBillingOrgId(req, undefined, { audit: false }),
      { feature: 'video', viaApiKey: Boolean(req.apiKeyInfo) }
    ),
  })
);

export const config = {
  api: { externalResolver: true },
};

export default handler;
