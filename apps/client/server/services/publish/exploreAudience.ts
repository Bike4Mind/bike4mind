import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { exploreListedFilter } from '@bike4mind/database/models/content/exploreListedFilter';
import type { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
import { isExplorePublicOpen } from './exploreAccess';
import { consumePublishAction } from './publishRateLimit';

/** The owner's own pages in Explore that signed-out visitors cannot see yet. */
const membersOnlyFilter = (ownerId: string): Record<string, unknown> => ({
  $and: [
    exploreListedFilter(),
    { ownerId, publishedAs: { $ne: 'organization' }, exploreAudience: { $ne: 'everyone' } },
  ],
});

/** How many of the owner's listed pages only signed-in users see. 0 while Explore is not open to anyone else. */
export async function countMembersOnlyPages(ownerId: string): Promise<number> {
  if (!(await isExplorePublicOpen())) return 0;
  return PublishedArtifact.countDocuments(membersOnlyFilter(ownerId));
}

/**
 * Shows every page the owner has in Explore to everyone, and returns how many that changed. The bulk form of
 * the PATCH that sets `exploreAudience`, so it takes the same trust gate and one publish action. The filter
 * is part of the write, so a page unlisted, narrowed or handed over meanwhile is left alone.
 */
export async function showOwnPagesToEveryone(
  user: { id: string } & NonNullable<Parameters<typeof assertOutboundActionAllowed>[0]>,
  request?: Parameters<typeof assertOutboundActionAllowed>[1]
): Promise<number> {
  const filter = membersOnlyFilter(String(user.id));
  if (!(await PublishedArtifact.exists(filter))) return 0;
  const { assertOutboundActionAllowed: assertAllowed } = await import('@server/auth/assertOutboundActionAllowed');
  await assertAllowed(user, request);
  const action = await consumePublishAction(user);
  try {
    const { modifiedCount } = await PublishedArtifact.updateMany(
      filter,
      { $set: { exploreAudience: 'everyone' } },
      { runValidators: true }
    );
    if (modifiedCount === 0) await action.refund();
    return modifiedCount;
  } catch (error) {
    await action.refund();
    throw error;
  }
}
