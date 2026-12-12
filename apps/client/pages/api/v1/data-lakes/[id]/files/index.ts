/**
 * GET /api/v1/data-lakes/{id}/files - a lake's member files, cursor-paginated (`listDataLakeFilesContract`).
 *
 * Same membership and liveness as the Data Lake viewer's browse. Summaries only, never a signed URL.
 * Member-scoped (`toMemberAccessContext`) like the rest of /api/v1/data-lakes: a platform admin who
 * is not a member of the lake gets a 404. The lake gate runs before the cursor is decoded, so its
 * 404 wins over a bad cursor.
 */
import { listDataLakeFilesContract, type ListDataLakeFilesResponse } from '@bike4mind/common';
import { dataLakeService } from '@bike4mind/services';
import { adminSettingsRepository, fabFileRepository, lakeAccessEventRepository } from '@bike4mind/database';
import { normalizeId } from '@bike4mind/utils/normalizeId';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { resolveAuditPrincipal } from '@bike4mind/server-utils/dataLakes/resolveAuditPrincipal';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { UnprocessableEntityError } from '@bike4mind/server-utils/utils/errors';
import { decodeCursor, encodeCursor } from '@server/utils/cursorPagination';
import { toPublicFileSummary } from '@server/files/toPublicFile';
import { lakeAccessDb } from '@server/dataLakes/lakeMembershipWrite';

const CURSOR_SCOPE = 'v1.data-lakes.files';

const handler = nextRouteForContract(listDataLakeFilesContract, {
  rateLimit: perUserRateLimit('GET /api/v1/data-lakes/[id]/files'),
})
  .use(requireFeatureEnabled('EnableDataLakes'))
  .get(async (req, res) => {
    const { limit, cursor } = req.validatedQuery;
    const ctx = await toMemberAccessContext(req);
    const lake = await dataLakeService.assertLakeAccess(req.validatedParams.id, ctx, {
      db: lakeAccessDb,
      logger: req.logger,
    });

    // Scoped to the lake, so a cursor minted while paging one lake is a 422 on another.
    const cursorScope = `${CURSOR_SCOPE}.${lake.id}`;
    const afterId = cursor === undefined ? undefined : decodeCursor(cursor, cursorScope);
    if (afterId !== undefined && !isValidObjectId(afterId)) {
      throw new UnprocessableEntityError('Invalid cursor');
    }

    const page = await fabFileRepository.findLakeMemberPage(dataLakeService.resolveLakeMembershipScope(lake), {
      afterId,
      limit,
    });
    const data = page.data.map(file => ({
      ...toPublicFileSummary(file),
      ingestion_status: dataLakeService.classifyIngestionStatus(file),
    }));

    // Only a non-empty page read lake content. Best-effort: recordLakeAccessEvent never rethrows for
    // a member read, and it is awaited so a serverless route does not freeze mid-write.
    if (data.length > 0) {
      await dataLakeService.recordLakeAccessEvent(
        lakeAccessEventRepository,
        {
          ...resolveAuditPrincipal(req.user, req.apiKeyInfo),
          organizationId: normalizeId(req.user.organizationId),
          resolvedLakeIds: [lake.id],
          fileIds: data.map(f => f.id),
          surface: 'data-lake-api-v1-files',
        },
        req.logger,
        adminSettingsRepository
      );
    }

    const lastId = page.data.at(-1)?.id;
    const body: ListDataLakeFilesResponse = {
      data,
      next_cursor: page.hasMore && lastId ? encodeCursor(cursorScope, String(lastId)) : null,
    };
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(body);
  });

export default handler;

export const config = {
  api: { externalResolver: true },
};
