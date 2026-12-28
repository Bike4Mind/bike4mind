import { z } from 'zod';
import type { IArtifactDocument } from '../types/entities/ArtifactRepositoryTypes';
import type { CommentPolicy } from './annotation';
import type { PublishScopeTier, PublishVisibility } from './publishedArtifact';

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

/** Length of ArtifactLiveState.viewsLast7Days. */
export const ARTIFACT_VIEW_TREND_DAYS = 7;

/** The newest live published page of an artifact. Never carries a gate secret, only its kind. */
export type ArtifactLiveState = {
  publicId: string;
  /** Path relative to the app origin, e.g. `/p/u/<userId>/<slug>`. */
  url: string;
  visibility: PublishVisibility;
  gateKind: ArtifactAccessGateKind | null;
  access: ArtifactAccessLevel;
  viewCount: number;
  /** Views on each of the last ARTIFACT_VIEW_TREND_DAYS UTC days, oldest first, zero-filled. */
  viewsLast7Days: number[];
  /** ISO time of the last counted view; null when none was recorded. */
  lastViewedAt: string | null;
  /** Short-lived signed link to the owner-only thumbnail; null when there is none. */
  thumbnailUrl: string | null;
  publishedAt: string | null;
  /** How many live pages link back to the artifact (one artifact may be published under several slugs). */
  liveCount: number;
  /** The owner chose to show this page in Explore (the server keeps it only while public and ungated). */
  listedInExplore: boolean;
  /** Shown to the page's team in Explore (the server keeps it only while the page is a Team page). */
  listedForTeam: boolean;
};

export type ArtifactListArtifactRow = IArtifactDocument & {
  rowKind: 'artifact';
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

/** Type chips for live pages that are not artifacts. Never stored on an Artifact row. */
export const ARTIFACT_LIST_REPLY_TYPE = 'reply';
export const ARTIFACT_LIST_FILE_TYPE = 'file';

/**
 * Why a bundle page has no artifact row: the artifact it was published from was deleted (or its
 * id no longer resolves), or it was uploaded directly with no artifact behind it.
 */
export type ArtifactPageOrphanReason = 'deletedArtifact' | 'uploadedDirectly';

/**
 * One live published page, in the shape the page-settings modal edits. Mirrors the owner's row of
 * `GET /api/publish/artifacts?mine=true` (listPublishedPages), so the two lists never disagree.
 */
export type ArtifactLibraryPage = {
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  title: string;
  description?: string;
  tags?: string[];
  visibility: PublishVisibility;
  commentPolicy?: CommentPolicy;
  discoverable?: boolean;
  /** Seeds the share dialog's "Show in Explore" switch. */
  listedInExplore?: boolean;
  /** Seeds the same switch on a Team page. */
  listedForTeam?: boolean;
  agentUpdatePermission?: { visibility: string } | null;
  source: {
    kind: 'bundle' | 'reply' | 'fabfile';
    artifactId?: string;
    artifactType?: string;
    sessionId?: string;
    messageId?: string;
    fabFileId?: string;
    reactSiblings?: string[];
  };
  size?: { totalBytes: number; fileCount: number };
  viewCount?: number;
  saveImageCount?: number;
  searchCount?: number;
  /** The five most-searched places, highest first. */
  topSearchTerms?: Array<{ term: string; count: number }>;
  publishedAt?: string;
  updatedAt?: string;
  gateKind?: ArtifactAccessGateKind;
  previousVersionMeta?: { sha256Index?: string };
  versionsCount?: number;
  /** Short-lived signed link to the owner-only thumbnail. */
  thumbnailUrl?: string;
  /** Owner-scoped listings only: views on each of the last ARTIFACT_VIEW_TREND_DAYS UTC days, oldest first. */
  viewsLast7Days?: number[];
  /** Owner-scoped listings only: ISO time of the last counted view, null when none was recorded. */
  lastViewedAt?: string | null;
};

/**
 * A live page with no live artifact row of its own: a published reply, a published file, or a
 * bundle whose artifact is gone or never existed. Always live; never returned for `notPublished`.
 */
export type ArtifactListPageRow = {
  rowKind: 'page';
  /** The page's publicId. Artifact ids are uuids, so the two never collide. */
  id: string;
  /** `reply`, `file`, or for a bundle its artifact type (`html` when unrecorded). */
  type: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  live: ArtifactLiveState;
  page: ArtifactLibraryPage;
  /** Set for bundle pages only. */
  orphanReason: ArtifactPageOrphanReason | null;
  /** For replies: whether the notebook still exists. Null for files and bundles. */
  sourceExists: boolean | null;
  /** For replies: the notebook name when the caller can open it; null otherwise. */
  sourceName: string | null;
};

export type ArtifactListItem = ArtifactListArtifactRow | ArtifactListPageRow;

export function isArtifactPageRow(item: ArtifactListItem): item is ArtifactListPageRow {
  return item.rowKind === 'page';
}

/**
 * Counts for the filter chips, over the rows the other filters match (status, access and type
 * filters themselves excluded, so each chip shows what selecting it would return). Page rows count
 * as live. `byAccess` counts a row under every access level one of its live pages has, so its
 * buckets can sum to more than `live`. `byType` keys are artifact types plus `reply` and `file`.
 */
export type ArtifactListFacets = {
  all: number;
  live: number;
  notPublished: number;
  byAccess: Record<ArtifactAccessLevel, number>;
  byType: Record<string, number>;
};

export type ArtifactListPagination = {
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
};

/**
 * Rows are ordered live first, then by the requested sort, then `_id`, across pages: page 2 of
 * All starts with whatever live rows page 1 did not hold.
 */
export type ArtifactListResponse = {
  artifacts: ArtifactListItem[];
  pagination: ArtifactListPagination;
  /** Present only when the request asked for `facets=true`. */
  facets?: ArtifactListFacets;
};
