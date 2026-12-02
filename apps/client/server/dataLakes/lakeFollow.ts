import { NotFoundError, type AccessContext } from '@bike4mind/common';
import { dataLakeAccessGrantRepository, dataLakeRepository, lakeFollowRepository } from '@bike4mind/database';
import { dataLakeService } from '@bike4mind/services';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';

/**
 * Follow and unfollow, shared by POST/DELETE /api/data-lakes/:id/follow and their /api/v1 twins.
 * Neither checks EnableLakeFollow: a follow is recorded either way and only takes effect where the
 * setting is on. Following is the reader's own choice, so neither writes lake History.
 */

/** Follows a public, active lake the caller can read. Returns the lake id. */
export async function followLake(lakeId: string, ctx: AccessContext): Promise<string> {
  // One 404 for a malformed id, an unknown lake, a lake the caller cannot read and a private lake.
  const notFound = () => new NotFoundError('Data lake not found');
  if (!isValidObjectId(lakeId)) throw notFound();
  const lake = await dataLakeService.assertLakeAccessById(lakeId, ctx, {
    db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
  });
  if (!lake.isPublic || lake.status !== 'active') throw notFound();

  await lakeFollowRepository.follow(ctx.userId, String(lake.id), 'user');
  return String(lake.id);
}

/** Checks no lake access, so it reveals nothing about a well-formed id. A malformed id gets follow's 404. */
export async function unfollowLake(userId: string, lakeId: string): Promise<void> {
  if (!isValidObjectId(lakeId)) throw new NotFoundError('Data lake not found');
  await lakeFollowRepository.unfollow(userId, lakeId);
}
