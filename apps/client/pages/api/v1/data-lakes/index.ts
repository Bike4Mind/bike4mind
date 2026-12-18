/**
 * GET /api/v1/data-lakes - the public, cursor-paginated twin of GET /api/data-lakes.
 *
 * Lists the caller's MEMBER reach (toMemberAccessContext): an admin key sees its owner's own
 * lakes, not every tenant's, because the public shape has no way to tell an integrator which
 * lakes are theirs and which they merely administer. Auth mode, scopes and query validation
 * come from `listDataLakesContract`.
 */
import { listDataLakesContract, type IDataLakeDocument } from '@bike4mind/common';
import { dataLakeService } from '@bike4mind/services';
import {
  adminSettingsRepository,
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  fabFileRepository,
} from '@bike4mind/database';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { resolveUserRateLimitPerMin } from '@bike4mind/server-utils/utils/userRateTier';
import { paginateById } from '@server/utils/cursorPagination';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { loadRegistryLakeStats, toPublicDataLake } from '@server/dataLakes/toPublicDataLake';
import { labelLakeAccessReasons } from '@server/dataLakes/lakeAccessReason';
import { resolveLakeAccessReasonCaller } from '@server/dataLakes/resolveLakeAccessReasonCaller';

const CURSOR_SCOPE = 'v1.data-lakes';

const handler = nextRouteForContract(listDataLakesContract, {
  rateLimit: rateLimit({
    limit: req => resolveUserRateLimitPerMin(req.user, req),
    windowMs: 60 * 1000,
    // Static route: the default pathname bucket is already stable, but named explicitly to match
    // the id-scoped routes' style and make the bucket auditable at a glance.
    bucket: '/api/v1/data-lakes',
  }),
})
  .use(requireFeatureEnabled('EnableDataLakes'))
  .get(async (req, res) => {
    const { limit, cursor, public_lakes } = req.validatedQuery;
    const ctx = await toMemberAccessContext(req);
    const lakes = await dataLakeService.listDataLakes(ctx, {
      db: {
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        settings: adminSettingsRepository,
      },
    });
    const { caller, followedLakeIds } = await resolveLakeAccessReasonCaller(ctx, req.logger);
    // Dropped before paging so a page never comes back short. No follow set (flag off) drops nothing.
    const labeled = labelLakeAccessReasons(lakes, caller, public_lakes === 'followed' && followedLakeIds !== undefined);
    const page = paginateById(labeled, { limit, cursor, scope: CURSOR_SCOPE });

    // The list rows are configs without the counts and timestamps the public shape carries, so
    // re-read just this page's documents; a built-in lake has none and is counted live instead.
    const dbLakeIds = page.items.filter(lake => !dataLakeService.isFallbackLake(lake)).map(lake => lake.id);
    const documents: IDataLakeDocument[] =
      dbLakeIds.length > 0 ? await dataLakeRepository.find({ _id: { $in: dbLakeIds } }) : [];
    const documentsById = new Map(documents.map(doc => [doc.id, doc]));

    const data = await Promise.all(
      page.items.map(async lake => {
        const liveStats = await loadRegistryLakeStats(lake, { fabFiles: fabFileRepository, logger: req.logger });
        // `canManage` is the list's own grant-aware flag (canManageLake over one batched grant read).
        return toPublicDataLake(documentsById.get(lake.id) ?? lake, liveStats, lake.canManage === true, {
          reason: lake.accessReason,
          isFollowed: followedLakeIds?.includes(lake.id),
        });
      })
    );

    return res.json({ data, next_cursor: page.nextCursor });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
