import {
  purgeOwnerPublishedArtifacts,
  purgeOwnerPublishedArtifactsBySource,
  type PublishedArtifactSources,
  type PurgedPublishedArtifact,
  type PurgeOwnerPublishedArtifactsResult,
} from '@bike4mind/database/models/content/purgeOwnerPublishedArtifacts';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { deletePublishThumbnails } from '../../utils/publishThumbnails';
import { recordExploreListingChange } from './exploreListingLog';
import { invalidatePublishCdnMany, toCacheTarget } from './invalidatePublishCdn';
import type { MinimalLogger } from './minimalLogger';

/**
 * Take down everything `userId` has published (see purgeOwnerPublishedArtifacts) and purge the
 * CDN for the public pages among them, the same way an owner delete does. Org pages handed to
 * their last publisher, and the official posts the user wrote (which stay live), are invalidated too, so a
 * cached copy stops naming the deleted owner.
 * Idempotent. The removed bundles' owner-only thumbnails are deleted from storage; transferred org
 * pages keep theirs, since they stay live.
 *
 * Awaited rather than fire-and-forget: this runs once per account deletion, and a Lambda can
 * freeze before a dangling promise sends. invalidatePublishCdnMany and deletePublishThumbnails
 * never throw.
 */
export async function purgeUserPublishedArtifacts(
  userId: string,
  { deletedBy, logger }: { deletedBy: string; logger?: MinimalLogger }
): Promise<PurgeOwnerPublishedArtifactsResult> {
  const result = await purgeOwnerPublishedArtifacts(userId, { deletedBy });
  const officialPosts = await PublishedArtifact.find({ ownerId: userId, publishedAs: 'organization', deletedAt: null })
    .select('publicId tier scopeId slug visibility source.kind')
    .lean<PurgedPublishedArtifact[]>();
  await invalidatePublicPages([...result.artifacts, ...result.transferred, ...officialPosts], logger);
  // Against the new owner: the log refuses an account that is being deleted.
  for (const page of result.transferred.filter(a => a.wasListedInExplore)) {
    await recordExploreListingChange({
      publicId: page.publicId,
      change: 'removed',
      reason: 'owner_changed',
      userId: page.ownerId,
    });
  }
  // Only bundles are ever rendered (apps/workers/src/queueHandlers/publishThumbnail.ts).
  await deletePublishThumbnails(
    result.artifacts.filter(a => a.source.kind === 'bundle').map(a => a.publicId),
    logger ?? console
  );
  logger?.info(
    `[PUBLISH] purged published artifacts for user ${userId}: artifacts=${result.artifacts.length} ` +
      `transferred=${result.transferred.length} ` +
      `annotations=${result.annotations} reports=${result.reports} viewAudits=${result.viewAudits}`
  );
  return result;
}

/**
 * Take down what `userId` published from notebooks, messages or files they just deleted (see
 * purgeOwnerPublishedArtifactsBySource) and purge the CDN for the public ones. Idempotent.
 * Replies and files never get a rendered thumbnail, so there are no thumbnail objects to delete.
 */
export async function unpublishUserArtifactsBySource(
  userId: string,
  sources: PublishedArtifactSources,
  { logger }: { logger?: MinimalLogger } = {}
): Promise<Omit<PurgeOwnerPublishedArtifactsResult, 'transferred'>> {
  const result = await purgeOwnerPublishedArtifactsBySource(userId, sources, { deletedBy: userId });
  await invalidatePublicPages(result.artifacts, logger);
  if (result.artifacts.length > 0) {
    logger?.info(
      `[PUBLISH] took down ${result.artifacts.length} ${sources.kind} artifact(s) for user ${userId} after their sources were deleted`
    );
  }
  return result;
}

async function invalidatePublicPages(artifacts: PurgedPublishedArtifact[], logger?: MinimalLogger) {
  const targets = artifacts.filter(a => a.visibility === 'public').map(toCacheTarget);
  await invalidatePublishCdnMany(targets, logger);
}
