import type { PublishScopeTier, PublishSourceKind } from '@bike4mind/common';
import { Organization } from '../infra/admin/OrganizationModel';
import { PublishedArtifact } from './PublishedArtifactModel';

export const SEARCH_SITEMAP_MAX_URLS = 50_000;

export interface SearchListedPublishedArtifact {
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  source: { kind: PublishSourceKind };
  publishedAt: Date;
}

/**
 * Newest publish first. Equality predicates stay so the planner can use the partial sitemap index.
 * Sorted on publishedAt, not updatedAt: view counting bumps updatedAt on every page view.
 */
export async function listSearchListedPublishedArtifacts(
  limit: number = SEARCH_SITEMAP_MAX_URLS
): Promise<SearchListedPublishedArtifact[]> {
  // An official post is served only while its org has official publishing on (loadLivePublisher in apps/client).
  const officialOrgs = await Organization.find({ 'officialPublishing.enabled': true, personal: { $ne: true } })
    .select('_id')
    .lean<Array<{ _id: unknown }>>();
  return PublishedArtifact.find({
    visibility: 'public',
    discoverable: true,
    ownerOnly: { $ne: true },
    deletedAt: null,
    accessGate: null,
    moderationStatus: { $ne: 'taken_down' },
    $or: [
      { publishedAs: { $ne: 'organization' } },
      { publishedAs: 'organization', scopeId: { $in: officialOrgs.map(org => String(org._id)) } },
    ],
  })
    .select({ _id: 0, publicId: 1, tier: 1, scopeId: 1, slug: 1, 'source.kind': 1, publishedAt: 1 })
    .sort({ publishedAt: -1, publicId: 1 })
    .limit(limit)
    .lean<SearchListedPublishedArtifact[]>();
}
