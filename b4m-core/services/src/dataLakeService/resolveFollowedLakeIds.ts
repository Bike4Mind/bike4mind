import type { IAdminSettingsRepository, ILakeFollowRepository } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

export interface FollowedLakeIdsAdapters {
  adminSettings?: Pick<IAdminSettingsRepository, 'getSettingsValue'>;
  lakeFollows?: Pick<ILakeFollowRepository, 'listLakeIdsForUser'>;
}

/**
 * The caller's followed lake ids for `dropUnfollowedPublic`, or undefined when EnableLakeFollow is
 * off, no follow repo is wired, or a read fails. Undefined means "do not filter", which is today's
 * behaviour: a public-only lake is readable by everyone, so degrading open withholds nothing private.
 */
export async function resolveFollowedLakeIds(
  db: FollowedLakeIdsAdapters,
  userId: string | undefined,
  logger?: Pick<Logger, 'warn'>
): Promise<string[] | undefined> {
  if (!userId || !db.lakeFollows || !db.adminSettings) return undefined;
  try {
    if ((await db.adminSettings.getSettingsValue('EnableLakeFollow')) !== true) return undefined;
    return await db.lakeFollows.listLakeIdsForUser(userId);
  } catch (err) {
    logger?.warn('[dataLakes] followed-lake read failed; unscoped retrieval keeps every public lake', err);
    return undefined;
  }
}
