import { z } from 'zod';
import type { IArtifactDocument } from '../types/entities/ArtifactRepositoryTypes';
import type { PublishVisibility } from './publishedArtifact';

/**
 * Shapes of `GET /api/artifacts` (the owner's artifact library). Live state comes from the
 * `published_artifacts` collection, never from `Artifact.publishedAt`, `visibility` or `status`,
 * which the publish flow does not keep in sync.
 */

export const ArtifactListSortBySchema = z.enum(['createdAt', 'updatedAt', 'title', 'type']);
export type ArtifactListSortBy = z.infer<typeof ArtifactListSortBySchema>;

/** `live`: at least one live published page links back to the artifact; `notPublished`: none does. */
export const ArtifactLiveStatusFilterSchema = z.enum(['live', 'notPublished']);
export type ArtifactLiveStatusFilter = z.infer<typeof ArtifactLiveStatusFilterSchema>;

/**
 * Who can open a live page. A gate outranks visibility: a passphrase-gated public page is
 * `passphrase`, because the gate is what a visitor meets first.
 */
export const ArtifactAccessLevelSchema = z.enum([
  'public',
  'organization',
  'project',
  'private',
  'passphrase',
  'domain',
]);
export type ArtifactAccessLevel = z.infer<typeof ArtifactAccessLevelSchema>;

export type ArtifactAccessGateKind = 'passphrase' | 'domain';

export function toArtifactAccessLevel(
  visibility: PublishVisibility,
  gateKind: ArtifactAccessGateKind | null
): ArtifactAccessLevel {
  return gateKind ?? visibility;
}

/** The newest live published page of an artifact. Never carries a gate secret, only its kind. */
export type ArtifactLiveState = {
  publicId: string;
  /** Path relative to the app origin, e.g. `/p/u/<userId>/<slug>`. */
  url: string;
  visibility: PublishVisibility;
  gateKind: ArtifactAccessGateKind | null;
  access: ArtifactAccessLevel;
  viewCount: number;
  /** Short-lived signed link to the owner-only thumbnail; null when there is none. */
  thumbnailUrl: string | null;
  publishedAt: string | null;
  /** How many live pages link back to the artifact (one artifact may be published under several slugs). */
  liveCount: number;
};

export type ArtifactListItem = IArtifactDocument & {
  /** Null when the artifact has no live published page. */
  live: ArtifactLiveState | null;
  /**
   * Whether the notebook (or, with no notebook, the project) the artifact was filed under still
   * exists. Null for a standalone artifact, which has no source.
   */
  sourceExists: boolean | null;
  /** The notebook or project name, when `sourceExists` is true; null otherwise. */
  sourceName: string | null;
};

/**
 * Counts for the filter chips, over the artifacts the other filters match (status and access
 * filters themselves excluded, so each chip shows what selecting it would return). `byAccess`
 * counts an artifact under every access level one of its live pages has, so its buckets can sum
 * to more than `live`.
 */
export type ArtifactListFacets = {
  all: number;
  live: number;
  notPublished: number;
  byAccess: Record<ArtifactAccessLevel, number>;
};

export type ArtifactListPagination = {
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
};

export type ArtifactListResponse = {
  artifacts: ArtifactListItem[];
  pagination: ArtifactListPagination;
  /** Present only when the request asked for `facets=true`. */
  facets?: ArtifactListFacets;
};
