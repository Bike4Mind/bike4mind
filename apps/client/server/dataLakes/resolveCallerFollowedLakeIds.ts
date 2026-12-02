import { dataLakeService } from '@bike4mind/services';
import { adminSettingsRepository, lakeFollowRepository } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';

/** The caller's followed lake ids, or undefined while EnableLakeFollow is off (see resolveFollowedLakeIds). */
export function resolveCallerFollowedLakeIds(userId: string, logger?: Logger): Promise<string[] | undefined> {
  return dataLakeService.resolveFollowedLakeIds(
    { adminSettings: adminSettingsRepository, lakeFollows: lakeFollowRepository },
    userId,
    logger
  );
}
