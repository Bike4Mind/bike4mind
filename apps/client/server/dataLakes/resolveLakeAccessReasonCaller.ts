import type { AccessContext } from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { spaceRepository } from '@bike4mind/database/models/infra/admin/SpaceModel';
import type { Logger } from '@bike4mind/observability';
import {
  grantedLakeReachFor,
  resolveEnforceReadGrantsResult,
  type LakeGrantReach,
} from '@bike4mind/services/dataLakeService/resolveLakeReadAccess';
import type { LakeAccessReasonCaller } from './lakeAccessReason';
import { resolveCallerFollowedLakeIds } from './resolveCallerFollowedLakeIds';

/**
 * The caller half of `lakeAccessReason`, shared by GET /api/data-lakes and the /api/v1 lake
 * resource so both label a lake the same way. `followedLakeIds` is undefined while EnableLakeFollow
 * is off; the reason is then never `followed`.
 */
export async function resolveLakeAccessReasonCaller(
  ctx: AccessContext,
  logger: Logger
): Promise<{ caller: LakeAccessReasonCaller; followedLakeIds: string[] | undefined }> {
  const includeReaders = (await resolveEnforceReadGrantsResult(adminSettingsRepository, logger)).enforced;
  const spaceIds = ctx.spaceIds ?? [];
  const orgIds = ctx.organizationIds ?? [];
  const withSpaces = includeReaders && spaceIds.length > 0;
  const [reach, directReach, followedLakeIds] = await Promise.all([
    grantedLakeReachFor(ctx.userId, orgIds, dataLakeAccessGrantRepository, includeReaders, spaceIds),
    withSpaces ? grantedLakeReachFor(ctx.userId, orgIds, dataLakeAccessGrantRepository, includeReaders, []) : null,
    resolveCallerFollowedLakeIds(ctx.userId, logger),
  ]);
  const spaceSharedLakes = directReach ? await resolveSpaceSharedLakes(ctx.userId, spaceIds, reach, directReach) : {};
  return {
    caller: {
      organizationIds: ctx.organizationIds ?? [],
      userTags: ctx.userTags,
      entitlementKeys: ctx.entitlementKeys ?? [],
      grantedLakeIds: reach.grantedLakeIds,
      orgGrantedLakes: reach.orgGrantedLakes,
      followedLakeIds: new Set(followedLakeIds ?? []),
      spaceSharedLakes,
    },
    followedLakeIds,
  };
}

const reachIds = (reach: LakeGrantReach): Set<string> =>
  new Set([...reach.grantedLakeIds, ...Object.values(reach.orgGrantedLakes).flat()]);

/**
 * The lakes `reach` holds only because of a Space grant, each named by one of the caller's Spaces that
 * shares it. Diffing reach with and without Spaces keeps the org containment rule in one place.
 */
async function resolveSpaceSharedLakes(
  userId: string,
  spaceIds: string[],
  reach: LakeGrantReach,
  directReach: LakeGrantReach
): Promise<Record<string, { id: string; name: string }>> {
  const direct = reachIds(directReach);
  const spaceOnly = [...reachIds(reach)].filter(id => !direct.has(id));
  if (spaceOnly.length === 0) return {};
  const [rows, spaces] = await Promise.all([
    dataLakeAccessGrantRepository.listSpaceReaderLakes(spaceIds, { activeAsOf: new Date() }),
    spaceRepository.listForUser(userId),
  ]);
  const nameById = new Map(spaces.map(s => [String(s.id), s.name]));
  const spaceByLake = new Map(rows.map(r => [r.dataLakeId, r.spaceIds.find(id => nameById.has(id))]));
  const out: Record<string, { id: string; name: string }> = {};
  for (const lakeId of spaceOnly) {
    const spaceId = spaceByLake.get(lakeId);
    if (spaceId) out[lakeId] = { id: spaceId, name: nameById.get(spaceId)! };
  }
  return out;
}
