/**
 * DELETE /api/v1/installed-apps/[appId] - revoke an install (revokeInstalledAppContract).
 * JWT only. The owner, or an admin of the install's organization, may revoke; anyone else gets 404.
 */
import { revokeInstalledAppContract } from '@bike4mind/common';
import { installedAppService } from '@bike4mind/services';
import { installedAppCoreAdapters } from '@bike4mind/server-utils/installedApps/installedAppAdapters';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';

const route = nextRouteForContract(revokeInstalledAppContract, {
  rateLimit: perUserRateLimit('DELETE /api/v1/installed-apps/[appId]'),
}).delete(async (req, res) => {
  const revoked = await installedAppService.revoke(req.user.id, req.validatedParams.appId, installedAppCoreAdapters());
  return res.json(revoked);
});

export const config = { api: { externalResolver: true } };
export default route;
