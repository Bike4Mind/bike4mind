/**
 * POST /api/v1/installed-apps - install an artifact version as an app (installAppContract).
 * GET  /api/v1/installed-apps - the caller's installs, newest first (listInstalledAppsContract).
 * JWT only. Access rules live in installedAppService; this file only binds the contracts.
 */
import { installAppContract, listInstalledAppsContract, UnprocessableEntityError } from '@bike4mind/common';
import { installedAppService } from '@bike4mind/services';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import {
  installAppAdapters,
  installedAppCoreAdapters,
} from '@bike4mind/server-utils/installedApps/installedAppAdapters';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { blockedAtZeroTierLimit, perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { decodeCursor, encodeCursor } from '@server/utils/cursorPagination';

const CURSOR_SCOPE = 'v1.installed-apps';

// An install renders and stores a bundle, so attempts get a fixed cap below the tier's general limit.
const INSTALL_ATTEMPTS_PER_MINUTE = 6;

const listRoute = nextRouteForContract(listInstalledAppsContract, {
  rateLimit: perUserRateLimit('GET /api/v1/installed-apps'),
  recordsActivity: false,
}).get(async (req, res) => {
  const { limit, cursor } = req.validatedQuery;
  const afterId = cursor === undefined ? undefined : decodeCursor(cursor, CURSOR_SCOPE);
  if (afterId !== undefined && !isValidObjectId(afterId)) throw new UnprocessableEntityError('Invalid cursor');
  const page = await installedAppService.list(req.user.id, { afterId, limit }, installedAppCoreAdapters());
  return res.json({
    data: page.items,
    next_cursor: page.nextAfterId === null ? null : encodeCursor(CURSOR_SCOPE, page.nextAfterId),
  });
});

const installRoute = nextRouteForContract(installAppContract, {
  rateLimit: rateLimit({
    limit: blockedAtZeroTierLimit(INSTALL_ATTEMPTS_PER_MINUTE),
    windowMs: 60 * 1000,
    bucket: 'POST /api/v1/installed-apps',
  }),
}).post(async (req, res) => {
  const installed = await installedAppService.install(req.user.id, req.validated, installAppAdapters());
  return res.status(201).json(installed);
});

export const config = { api: { externalResolver: true } };
export default dispatchByMethod({ GET: listRoute, POST: installRoute });
