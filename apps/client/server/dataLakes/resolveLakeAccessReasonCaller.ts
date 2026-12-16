import type { AccessContext } from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import type { Logger } from '@bike4mind/observability';
import {
  grantedLakeReachFor,
  resolveEnforceReadGrantsResult,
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
  const [reach, followedLakeIds] = await Promise.all([
    grantedLakeReachFor(
      ctx.userId,
      ctx.organizationIds ?? [],
      dataLakeAccessGrantRepository,
      includeReaders,
      ctx.spaceIds
    ),
    resolveCallerFollowedLakeIds(ctx.userId, logger),
  ]);
  return {
    caller: {
      organizationIds: ctx.organizationIds ?? [],
      userTags: ctx.userTags,
      entitlementKeys: ctx.entitlementKeys ?? [],
      grantedLakeIds: reach.grantedLakeIds,
      orgGrantedLakes: reach.orgGrantedLakes,
      followedLakeIds: new Set(followedLakeIds ?? []),
    },
    followedLakeIds,
  };
}
