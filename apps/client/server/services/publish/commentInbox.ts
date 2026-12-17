import type { AnnotationDto, PublishScopeTier } from '@bike4mind/common';
import { Annotation, PublishedArtifact } from '@bike4mind/database';
import { buildPublishUrlPath } from '@bike4mind/server-utils/services/publish/paths';
import { toAnnotationDto, type AnnotationLean } from './annotations';
import { heldPublicationsFilter } from './publicationControl';
import { absolutePublishUrl } from './publishedPageUrl';

/**
 * The owner's comment inbox: comments across every live page the caller owns and still holds
 * (ownerId plus heldPublicationsFilter, not admin or org-manager reach), oldest change first, keyset-paged on (updatedAt, _id). Backs
 * GET /api/v1/published-pages/comments; the page GET reuses countOpenComments.
 */

export interface CommentInboxPage {
  publicId: string;
  title: string;
  url: string;
  openCommentCount: number;
  /** The page's current version, so a caller can tell a comment on an older one without reading each page. */
  sha256Index: string | null;
}

export interface CommentInboxInput {
  userId: string;
  status: 'open' | 'all';
  /** Inclusive lower bound on updatedAt: a catch-up caller sees new comments and changes to old ones. */
  since?: Date;
  page: { limit: number; after?: { at: Date; id: string } };
}

export interface CommentInboxResult {
  items: Array<{ comment: AnnotationDto; page: CommentInboxPage }>;
  hasMore: boolean;
}

interface OwnedPageLean {
  publicId: string;
  title: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  sha256Index?: string;
}

const liveComments = (publicIds: string[]) => ({
  publicId: { $in: publicIds },
  deletedAt: null,
  kind: 'comment' as const,
});

/** Unresolved live comments per page. Every id passed is in the map, 0 when it has none. */
export async function countOpenComments(publicIds: string[]): Promise<Map<string, number>> {
  const counts = new Map(publicIds.map(id => [id, 0]));
  if (publicIds.length === 0) return counts;
  const rows = await Annotation.aggregate<{ _id: string; count: number }>([
    { $match: { ...liveComments(publicIds), resolvedAt: null } },
    { $group: { _id: '$publicId', count: { $sum: 1 } } },
  ]);
  for (const row of rows) counts.set(row._id, row.count);
  return counts;
}

export async function listCommentInbox({
  userId,
  status,
  since,
  page,
}: CommentInboxInput): Promise<CommentInboxResult> {
  const owned = await PublishedArtifact.find({
    ownerId: userId,
    deletedAt: null,
    ...(await heldPublicationsFilter(userId)),
  })
    .select('publicId title tier scopeId slug sha256Index')
    .lean<OwnedPageLean[]>();
  if (owned.length === 0) return { items: [], hasMore: false };

  const { after } = page;
  const found = await Annotation.find({
    ...liveComments(owned.map(p => p.publicId)),
    ...(status === 'open' && { resolvedAt: null }),
    ...(since && { updatedAt: { $gte: since } }),
    ...(after && {
      $or: [{ updatedAt: { $gt: after.at } }, { updatedAt: after.at, _id: { $gt: after.id } }],
    }),
  })
    .sort({ updatedAt: 1, _id: 1 })
    .limit(page.limit + 1)
    .lean<Array<AnnotationLean & { updatedAt: Date }>>();
  const hasMore = found.length > page.limit;
  const rows = hasMore ? found.slice(0, page.limit) : found;

  const onPage = [...new Set(rows.map(r => r.publicId))];
  const counts = await countOpenComments(onPage);
  const byId = new Map(owned.map(p => [p.publicId, p]));
  const pages = new Map<string, CommentInboxPage>(
    onPage.map(publicId => {
      const p = byId.get(publicId)!;
      return [
        publicId,
        {
          publicId,
          title: p.title,
          url: absolutePublishUrl(buildPublishUrlPath(p.tier, p.scopeId, p.slug)),
          openCommentCount: counts.get(publicId) ?? 0,
          sha256Index: p.sha256Index || null,
        },
      ];
    })
  );
  return { items: rows.map(r => ({ comment: toAnnotationDto(r), page: pages.get(r.publicId)! })), hasMore };
}
