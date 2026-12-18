import { resolveFollowedLakeIds } from '@bike4mind/services/dataLakeService/resolveFollowedLakeIds';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { lakeFollowRepository } from '@bike4mind/database/models/ai/LakeFollowModel';
import type { Logger } from '@bike4mind/observability';

/** The caller's followed lake ids, or undefined while EnableLakeFollow is off (see resolveFollowedLakeIds). */
export function resolveCallerFollowedLakeIds(userId: string, logger?: Logger): Promise<string[] | undefined> {
  return resolveFollowedLakeIds(
    { adminSettings: adminSettingsRepository, lakeFollows: lakeFollowRepository },
    userId,
    logger
  );
}
