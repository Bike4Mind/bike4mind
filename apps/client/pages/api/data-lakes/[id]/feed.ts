import { Request } from 'express';
import { decodeLakeFeedCursor } from '@bike4mind/common';
import {
  adminSettingsRepository,
  dataLakeAccessGrantRepository,
  dataLakeProposalRepository,
  dataLakeRepository,
  dataLakeResearchRunRepository,
  fabFileRepository,
  lakeConfigChangeEventRepository,
  lakeMembershipChangeEventRepository,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { dataLakeService } from '@bike4mind/services';
import { recordLakeRead } from '@server/dataLakes/recordLakeRead';
import { baseApi } from '@server/middlewares/baseApi';

const readGateLogger = new Logger({ metadata: { handler: 'dataLakeFeed' } });

/**
 * GET /api/data-lakes/:id/feed?before=<cursor>&limit=<n>
 *
 * What is new on a lake: files that joined it and finished research runs, newest first. Readable
 * by anyone who can read the lake; `listLakeFeed` projects a reader's response down, so manage-only
 * detail never leaves the server. `jwtOnly`: the app's page is the only consumer, with no contract.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .get(async (req: Request<{ id: string }, unknown, unknown, { id: string; before?: string; limit?: string }>, res) => {
    const { id, before, limit } = req.query;
    const ctx = await toAccessContext(req);
    const { lake, grants } = await dataLakeService.assertLakeAccessWithGrantsById(id, ctx, {
      db: {
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        settings: adminSettingsRepository,
      },
      logger: readGateLogger,
    });

    const cursor = before ? decodeLakeFeedCursor(before) : undefined;
    if (before && !cursor) throw new BadRequestError('`before` is not a feed cursor.');

    const page = await dataLakeService.listLakeFeed(
      lake,
      { ctx, grants },
      { before: cursor, limit: limit ? Number(limit) : undefined },
      {
        db: {
          lakeMembershipChangeEvents: lakeMembershipChangeEventRepository,
          lakeConfigChangeEvents: lakeConfigChangeEventRepository,
          dataLakeResearchRuns: dataLakeResearchRunRepository,
          dataLakeProposals: dataLakeProposalRepository,
          fabFiles: fabFileRepository,
        },
      }
    );

    if (page.items.length > 0) {
      const fileIds = page.items.flatMap(item => (item.kind === 'file_added' ? [item.fabFileId] : []));
      await recordLakeRead(req, { lakeIds: [lake.id], fileIds, surface: 'data-lake-feed' });
    }
    return res.json(page);
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
