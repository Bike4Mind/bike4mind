import type { AccessContext, BrowsePublicDataLakesResult } from '@bike4mind/common';
import {
  adminSettingsRepository,
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  dataLakeResearchConfigRepository,
  lakeAccessEventRepository,
  lakeFollowRepository,
  userRepository,
} from '@bike4mind/database';
import { dataLakeService } from '@bike4mind/services';
import { normalizeId } from '@bike4mind/utils/normalizeId';
import { resolveAuditPrincipal } from '@bike4mind/server-utils/dataLakes/resolveAuditPrincipal';
import type { Request } from 'express';

/**
 * The public-lake catalog read behind GET /api/data-lakes/public and GET /api/v1/public-data-lakes.
 * `recordedCount` limits the audit row to the lakes actually served, for a caller that fetched one
 * extra row to learn whether another page exists.
 */
export async function browsePublicLakes(
  req: Request,
  ctx: AccessContext,
  opts: { search?: string; limit?: number; offset?: number; after?: { name: string; id: string } },
  recordedCount?: number
): Promise<BrowsePublicDataLakesResult> {
  const result = await dataLakeService.browsePublicDataLakes(ctx, opts, {
    db: {
      dataLakes: dataLakeRepository,
      users: userRepository,
      dataLakeAccessGrants: dataLakeAccessGrantRepository,
      settings: adminSettingsRepository,
      lakeFollows: lakeFollowRepository,
      researchConfigs: dataLakeResearchConfigRepository,
    },
  });

  // Best-effort audit write - the browsed lakes themselves ARE the result, so no
  // tag-attribution step is needed; every returned lake goes straight into resolvedLakeIds.
  // Deliberately recorded as an access even though it is metadata (name/description), not
  // content: this catalog listing reveals which lakes exist, and data-lake-public-browse is its
  // own surface precisely so a discovery listing here never gets conflated with an actual
  // content read on data-lake-articles/chat-kb-* when someone reads listByLake later. Skipped
  // entirely on an empty page: zero lakes browsed is not a lake access. Awaited (never
  // rethrows): a per-request serverless route must not race a post-response environment freeze.
  const served = result.data.slice(0, recordedCount ?? result.data.length);
  if (served.length > 0) {
    await dataLakeService.recordLakeAccessEvent(
      lakeAccessEventRepository,
      {
        ...resolveAuditPrincipal(req.user, req.apiKeyInfo),
        organizationId: normalizeId(req.user.organizationId),
        resolvedLakeIds: served.map(lake => lake.id),
        surface: 'data-lake-public-browse',
        ...(opts.search ? { queryText: opts.search } : {}),
      },
      req.logger,
      adminSettingsRepository
    );
  }
  return result;
}
