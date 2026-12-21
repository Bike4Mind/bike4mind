/**
 * GET /api/v1/installed-apps/[appId]/bundle - the install's pinned bundle and short-lived download
 * URLs for its files (getInstalledAppBundleContract). JWT only; the owner's launch-time check.
 */
import { getInstalledAppBundleContract } from '@bike4mind/common';
import { installedAppService } from '@bike4mind/services';
import { installedAppBundleAdapters } from '@bike4mind/server-utils/installedApps/installedAppAdapters';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';

const route = nextRouteForContract(getInstalledAppBundleContract, {
  rateLimit: perUserRateLimit('GET /api/v1/installed-apps/[appId]/bundle'),
  recordsActivity: false,
}).get(async (req, res) => {
  const bundle = await installedAppService.getBundle(
    req.user.id,
    req.validatedParams.appId,
    installedAppBundleAdapters()
  );
  return res.json(bundle);
});

export const config = { api: { externalResolver: true } };
export default route;
