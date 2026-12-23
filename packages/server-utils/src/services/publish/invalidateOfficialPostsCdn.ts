import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { invalidateOrganizationPagesCdn, invalidatePublishCdnMany, toCacheTarget } from './invalidatePublishCdn';
import type { MinimalLogger } from './minimalLogger';

/**
 * Drop the cached copies of an organization's official posts once they stop being served (official
 * publishing turned off, or the organization deleted). Run after that change commits. Never throws: the
 * change stands either way and the cache TTL bounds a missed copy.
 */
export async function invalidateOfficialPostsCdn(organizationId: string, logger: MinimalLogger): Promise<void> {
  // Stored scope ids are lowercase (officialScopeId); this id can come straight from a request path.
  const scopeId = organizationId.toLowerCase();
  try {
    const posts = await PublishedArtifact.find({
      tier: 'organization',
      scopeId,
      publishedAs: 'organization',
      deletedAt: null,
    })
      .select('publicId tier scopeId slug source.kind')
      .lean<Array<Parameters<typeof toCacheTarget>[0]>>();
    const targets = posts.map(toCacheTarget);
    if (targets.some(target => target.sourceKind === 'bundle')) {
      await invalidateOrganizationPagesCdn(scopeId, logger);
    }
    await invalidatePublishCdnMany(
      targets.filter(target => target.sourceKind !== 'bundle'),
      logger
    );
  } catch (error) {
    logger.warn(`[PUBLISH] could not purge official posts of organization ${organizationId}: ${String(error)}`);
  }
}
