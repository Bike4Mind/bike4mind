import type { PublishScopeTier } from '@bike4mind/common';
import { PublishedArtifact } from './PublishedArtifactModel';

export const SEARCH_SITEMAP_MAX_URLS = 50_000;

export interface SearchListedPublishedArtifact {
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  updatedAt: Date;
}

/** Newest first. Equality predicates stay so the planner can use the partial sitemap index. */
export async function listSearchListedPublishedArtifacts(
  limit: number = SEARCH_SITEMAP_MAX_URLS
): Promise<SearchListedPublishedArtifact[]> {
  return PublishedArtifact.find({
    visibility: 'public',
    discoverable: true,
    deletedAt: null,
    accessGate: null,
    moderationStatus: { $ne: 'taken_down' },
  })
    .select({ _id: 0, tier: 1, scopeId: 1, slug: 1, updatedAt: 1 })
    .sort({ updatedAt: -1 })
    .limit(limit)
    .lean<SearchListedPublishedArtifact[]>();
}
