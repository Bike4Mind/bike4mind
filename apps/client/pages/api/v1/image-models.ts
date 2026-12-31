/** GET /api/v1/image-models - the image models this caller can use right now, best first. */
import { listImageModelsContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { listCallerImageModels } from '@server/utils/callerImageModels';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { resolveMediaBillingOrgId } from '@server/billing/resolveMediaBillingOrgId';

const handler = nextRouteForContract(listImageModelsContract, {
  exemptReadsFromDailyRateLimit: true,
  rateLimit: perUserRateLimit('GET /api/v1/image-models'),
}).get(async (req, res) => {
  const organizationId = await resolveMediaBillingOrgId(req, undefined, { audit: false });
  const models = await listCallerImageModels(req.user, req.logger, {
    organizationId,
    viaApiKey: Boolean(req.apiKeyInfo),
  });
  res.json({ models });
});

export const config = {
  api: { externalResolver: true },
};

export default handler;
