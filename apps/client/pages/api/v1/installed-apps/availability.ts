/**
 * GET /api/v1/installed-apps/availability - whether the setting lets the caller install an artifact
 * (getInstalledAppAvailabilityContract). JWT only.
 */
import { getInstalledAppAvailabilityContract } from '@bike4mind/common';
import { installedAppService } from '@bike4mind/services';
import { installAppAdapters } from '@bike4mind/server-utils/installedApps/installedAppAdapters';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';

const route = nextRouteForContract(getInstalledAppAvailabilityContract, {
  rateLimit: perUserRateLimit('GET /api/v1/installed-apps/availability'),
  recordsActivity: false,
}).get(async (req, res) => {
  const answer = await installedAppService.availability(
    req.user.id,
    req.validatedQuery.artifact_id,
    installAppAdapters()
  );
  return res.json(answer);
});

export const config = { api: { externalResolver: true } };
export default route;
