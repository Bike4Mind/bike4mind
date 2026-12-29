import type { PublishedAddress } from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database';
import { buildPublishUrlPath } from '@bike4mind/server-utils/services/publish/paths';
import { convertedFromUserSpace } from '@server/services/publish/formerAddress';
import { heldPublicationsFilter } from '@server/services/publish/publicationControl';
import { absolutePublishUrl, LATEST_PAGE_FIRST } from '@server/services/publish/publishedPageUrl';

type PublishedPageRow = PublishedAddress & { source?: { artifactId?: string } };

/**
 * Resolves the caller's own published page URL for each artifact id in ONE query, so a list never
 * N+1s. Only pages the caller owns count (the same predicate as the publish route's previous-page
 * lookup), so a sharee never learns another owner's page URL. Ids with no page are absent. When an
 * artifact has several pages the latest wins, the same one republish and unpublish act on.
 */
export async function loadPublishedUrls(userId: string, artifactIds: string[]): Promise<Map<string, string>> {
  if (artifactIds.length === 0) return new Map();
  const pages = await PublishedArtifact.find({
    'source.artifactId': { $in: artifactIds },
    ownerId: userId,
    deletedAt: null,
    // The held filter drops a post the caller can no longer publish to, which is also one that is not served.
    $and: [
      await heldPublicationsFilter(userId),
      { $or: [{ tier: 'user', scopeId: userId }, convertedFromUserSpace(userId)] },
    ],
  })
    .sort(LATEST_PAGE_FIRST)
    .select('tier scopeId slug source.artifactId')
    .lean<PublishedPageRow[]>();

  const urls = new Map<string, string>();
  for (const page of pages) {
    const artifactId = page.source?.artifactId;
    if (artifactId && !urls.has(artifactId)) {
      urls.set(artifactId, absolutePublishUrl(buildPublishUrlPath(page.tier, page.scopeId, page.slug)));
    }
  }
  return urls;
}
