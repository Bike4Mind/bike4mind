import { Request } from 'express';
import { baseApi } from '@server/middlewares/baseApi';
import { DATA_LAKE_READ_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import {
  resolveAccessibleLakes,
  queryDataLakeTagCounts,
  queryScopedDataLakeTagCounts,
} from '@bike4mind/server-utils/dataLakes/index';
import { narrowAccessibleLakes } from '@bike4mind/server-utils/dataLakes/narrowAccessibleLakes';
import { BadRequestError } from '@bike4mind/common';
import { resolvePanelLakes } from '@server/dataLakes/resolvePanelLakes';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';

/**
 * GET /api/data-lakes/tag-counts
 *
 * Tag counts for the Data Lakes tag tree (consolidates the former
 * `/api/opti/tag-counts` twin). Access is lake-scoped via
 * `resolveAccessibleLakes` - same rationale as `articles.ts`: the
 * `EnableDataLakes` flag stays on the lake-management/ingestion surface only.
 *
 * `tagCounts` rows are tag-tree PATHS, not stored tags: `{ tag, count, fileCount }`, where `count`
 * is files tagged exactly `tag` and `fileCount` is distinct files at or under it. Every ancestor
 * path of a stored tag gets a row, so a row with `count: 0` is an ancestor-only path that no file
 * carries itself - an API-key caller listing tags should skip those (see countDataLakeTagsByPrefix).
 *
 * With one or more `lakeId` params (repeatable), returns `{ tagCounts }` for just those lakes,
 * counted over their membership (see queryScopedDataLakeTagCounts). Without it, the full
 * all-lakes payload.
 *
 * `scope=panel` counts over the lakes the caller reaches as a member and follows (the workspace
 * panel's set, see resolvePanelLakes) instead of everything `resolveAccessibleLakes` admits. It
 * only narrows: an admin's panel tree no longer spans every tenant, and `lakeId` stays a subset check.
 */
const handler = baseApi({ requiredScopes: DATA_LAKE_READ_SCOPES }).get(async (req: Request, res) => {
  const rawScope = req.query.scope;
  if (rawScope !== undefined && rawScope !== 'panel') {
    throw new BadRequestError('scope must be "panel"');
  }
  const lakes =
    rawScope === 'panel'
      ? await resolvePanelLakes(req, {
          dataLakes: dataLakeRepository,
          dataLakeAccessGrants: dataLakeAccessGrantRepository,
          settings: adminSettingsRepository,
        })
      : await resolveAccessibleLakes(req);
  if (req.query.lakeId !== undefined) {
    return res.json(await queryScopedDataLakeTagCounts(req, narrowAccessibleLakes(lakes, req.query.lakeId)));
  }
  const result = await queryDataLakeTagCounts(req, lakes);
  return res.json(result);
});

export const config = {
  api: { externalResolver: true },
};

export default handler;
