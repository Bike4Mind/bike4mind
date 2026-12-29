import { ExploreEvents, type ExploreListingReason } from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { logEventSafe } from '../../utils/analyticsLog';
import type { MinimalLogger } from './minimalLogger';

export interface ExploreListingChange {
  publicId: string;
  change: 'added' | 'removed';
  reason: ExploreListingReason;
  /** Whose activity this is: who made the change, or the new owner when the page changed hands. */
  userId: string;
}

/** Log that a page entered or left Explore. Call after the write, only for a real change. Never throws. */
export async function recordExploreListingChange({
  publicId,
  change,
  reason,
  userId,
}: ExploreListingChange): Promise<void> {
  await logEventSafe({ type: ExploreEvents.EXPLORE_LISTING_CHANGED, userId, metadata: { publicId, change, reason } });
}

/**
 * Listed pages a member owns in an organization's namespace leave Explore when their departure hands
 * the pages on (PublishedArtifactRepository.transferOrgTierOwnership). Call before the departure's
 * transaction, and the returned function after it commits, so a retried transaction logs nothing twice.
 * Never throws: the log must not stop a member from being removed.
 */
export async function trackExploreListingHandover(
  organizationId: string,
  memberId: string,
  logger?: MinimalLogger
): Promise<() => Promise<void>> {
  try {
    const listed: string[] = await PublishedArtifact.distinct('publicId', {
      tier: 'organization',
      // The route param may be spelled in upper case; stored ids are canonical lower-case hex.
      scopeId: organizationId.toLowerCase(),
      ownerId: memberId.toLowerCase(),
      listedInExplore: true,
      deletedAt: null,
    });
    return () => recordHandover(listed, memberId.toLowerCase(), logger);
  } catch (error) {
    logger?.warn(`[EXPLORE] Could not read the listed pages of a departing member: ${String(error)}`);
    return async () => {};
  }
}

async function recordHandover(publicIds: string[], previousOwnerId: string, logger?: MinimalLogger): Promise<void> {
  if (publicIds.length === 0) return;
  try {
    const moved = await PublishedArtifact.find({ publicId: { $in: publicIds }, ownerId: { $ne: previousOwnerId } })
      .select('publicId ownerId')
      .lean<{ publicId: string; ownerId: string }[]>();
    for (const { publicId, ownerId } of moved) {
      await recordExploreListingChange({ publicId, change: 'removed', reason: 'owner_changed', userId: ownerId });
    }
  } catch (error) {
    logger?.warn(`[EXPLORE] Could not log the pages a departure took out of Explore: ${String(error)}`);
  }
}
