/**
 * GET /api/v1/data-lakes/{id}/feed - what is new on a lake, newest first (`listDataLakeFeedContract`).
 *
 * Public twin of GET /api/data-lakes/:id/feed, on the same `listLakeFeed`. Always the reader
 * projection, managers included: a key or an MCP client can carry its output anywhere, and spend and
 * decisions have their own v1 endpoints. Member-scoped like the rest of /api/v1/data-lakes, and the
 * lake gate runs before the cursor is decoded, so its 404 wins over a bad cursor.
 */
import {
  decodeLakeFeedCursor,
  listDataLakeFeedContract,
  type DataLakeFeedItem,
  type LakeFeedItem,
  type ListDataLakeFeedResponse,
} from '@bike4mind/common';
import { dataLakeService } from '@bike4mind/services';
import {
  adminSettingsRepository,
  dataLakeProposalRepository,
  dataLakeResearchRunRepository,
  fabFileRepository,
  lakeAccessEventRepository,
  lakeConfigChangeEventRepository,
  lakeMembershipChangeEventRepository,
} from '@bike4mind/database';
import { normalizeId } from '@bike4mind/utils/normalizeId';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { toMemberAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { resolveAuditPrincipal } from '@bike4mind/server-utils/dataLakes/resolveAuditPrincipal';
import { UnprocessableEntityError } from '@bike4mind/server-utils/utils/errors';
import { decodeCursor, encodeCursor } from '@server/utils/cursorPagination';
import { lakeAccessDb } from '@server/dataLakes/lakeMembershipWrite';

const CURSOR_SCOPE = 'v1.data-lakes.feed';

const toPublicFeedItem = (item: LakeFeedItem): DataLakeFeedItem =>
  item.kind === 'file_added'
    ? {
        type: 'file_added',
        id: item.id,
        at: item.at,
        file_id: item.fabFileId,
        file_name: item.fileName,
        mime_type: item.mimeType ?? null,
        source: item.source ? { host: item.source.host ?? null, found_by_research: item.source.foundByResearch } : null,
      }
    : { type: 'run_finished', id: item.id, at: item.at, added_count: item.addedCount };

const handler = nextRouteForContract(listDataLakeFeedContract, {
  rateLimit: perUserRateLimit('GET /api/v1/data-lakes/[id]/feed'),
})
  .use(requireFeatureEnabled('EnableDataLakes'))
  .get(async (req, res) => {
    const { limit, cursor } = req.validatedQuery;
    const ctx = await toMemberAccessContext(req);
    const { lake, grants } = await dataLakeService.assertLakeAccessWithGrantsById(req.validatedParams.id, ctx, {
      db: lakeAccessDb,
      logger: req.logger,
    });

    // Scoped to the lake, so a cursor minted while paging one lake is a 422 on another.
    const cursorScope = `${CURSOR_SCOPE}.${lake.id}`;
    const before = cursor === undefined ? undefined : decodeLakeFeedCursor(decodeCursor(cursor, cursorScope));
    if (cursor !== undefined && !before) throw new UnprocessableEntityError('Invalid cursor');

    const page = await dataLakeService.listLakeFeed(
      lake,
      { ctx, grants },
      { before, limit },
      {
        db: {
          lakeMembershipChangeEvents: lakeMembershipChangeEventRepository,
          lakeConfigChangeEvents: lakeConfigChangeEventRepository,
          dataLakeResearchRuns: dataLakeResearchRunRepository,
          dataLakeProposals: dataLakeProposalRepository,
          fabFiles: fabFileRepository,
        },
      },
      { projection: 'reader' }
    );

    const fileIds = page.items.flatMap(item => (item.kind === 'file_added' ? [item.fabFileId] : []));
    if (fileIds.length > 0) {
      await dataLakeService.recordLakeAccessEvent(
        lakeAccessEventRepository,
        {
          ...resolveAuditPrincipal(req.user, req.apiKeyInfo),
          organizationId: normalizeId(req.user.organizationId),
          resolvedLakeIds: [lake.id],
          fileIds,
          surface: 'data-lake-api-v1-feed',
        },
        req.logger,
        adminSettingsRepository
      );
    }

    const body: ListDataLakeFeedResponse = {
      data: page.items.map(toPublicFeedItem),
      next_cursor: page.hasMore && page.nextCursor ? encodeCursor(cursorScope, page.nextCursor) : null,
    };
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json(body);
  });

export default handler;

export const config = {
  api: { externalResolver: true },
};
