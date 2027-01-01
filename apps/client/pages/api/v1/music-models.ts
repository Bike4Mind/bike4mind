/** GET /api/v1/music-models - the music models this caller can use right now. */
import { listMusicModelsContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { getMusicModelAvailabilityDeps } from '@bike4mind/server-utils/generationJobs/modelAvailability';
import { listUsableMusicModels } from '@bike4mind/server-utils/musicGenerations/listUsableMusicModels';
import { filterAdmittedMediaModels } from '@bike4mind/server-utils/billing/assertMediaModelAdmission';
import { resolveMediaBillingOrgId } from '@server/billing/resolveMediaBillingOrgId';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';

const handler = nextRouteForContract(listMusicModelsContract, {
  exemptReadsFromDailyRateLimit: true,
  rateLimit: perUserRateLimit('GET /api/v1/music-models'),
}).get(async (req, res) =>
  res.json({
    models: await filterAdmittedMediaModels(
      req.user,
      await listUsableMusicModels(req.user.id, getMusicModelAvailabilityDeps()),
      await resolveMediaBillingOrgId(req, undefined, { audit: false }),
      { feature: 'music', viaApiKey: Boolean(req.apiKeyInfo) }
    ),
  })
);

export const config = {
  api: { externalResolver: true },
};

export default handler;
