import { PublishedArtifact } from '@bike4mind/database';
import { absolutePublishUrl } from '@server/services/publish/publishStoredArtifact';
import { buildPublishUrlPath } from '@server/services/publish';

type PublishedPageRow = { slug: string; source?: { artifactId?: string } };

/**
 * Resolves the caller's own published page URL for each artifact id in ONE query, so a list never
 * N+1s. Only pages the caller owns count (the same predicate as the publish route's previous-page
 * lookup), so a sharee never learns another owner's page URL. Ids with no page are absent.
 */
export async function loadPublishedUrls(userId: string, artifactIds: string[]): Promise<Map<string, string>> {
  if (artifactIds.length === 0) return new Map();
  const pages = await PublishedArtifact.find({
    'source.artifactId': { $in: artifactIds },
    ownerId: userId,
    tier: 'user',
    scopeId: userId,
    deletedAt: null,
  })
    .select('slug source.artifactId')
    .lean<PublishedPageRow[]>();

  const urls = new Map<string, string>();
  for (const page of pages) {
    const artifactId = page.source?.artifactId;
    if (artifactId) urls.set(artifactId, absolutePublishUrl(buildPublishUrlPath('user', userId, page.slug)));
  }
  return urls;
}
