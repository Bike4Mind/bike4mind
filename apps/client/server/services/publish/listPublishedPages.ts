import { ARTIFACT_VIEW_TREND_DAYS, viewsForLastDays, type DailyViewBucket } from '@bike4mind/common';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { Project } from '@bike4mind/database/models/content/ProjectModel';
// Sibling files, not the @server/services/publish barrel: the barrel reaches the annotations service,
// which loads the @bike4mind/database root.
import { buildListVisibilityFilter } from './buildListFilter';
import { buildListQuery, type ListQueryParams } from './buildListQuery';
import { excludeNonLiveOwners } from './loadLiveOwner';
import type { PublishUser } from './checkScopePermission';
import { CONVERTED_PAGES } from './formerAddress';
import { heldPublicationsFilter, ownerLivePublicationsFilter } from './publicationControl';
import { finishPageRow, pageRowProjection } from './ownerPageRow';
import { signOwnerThumbnailUrl } from './thumbnailUrl';

/**
 * Listing published pages, apart from managePublishedPages so GET /api/publish/artifacts (a hot route,
 * baseApi.importGraph.repo.test.ts) loads only what a list needs. managePublishedPages re-exports it.
 */

export type PublishedPageRecord = Record<string, unknown>;

/** Matches the pre-paging hard cap, so a caller that sends no `limit` is unaffected. */
export const LIST_DEFAULT_LIMIT = 200;
export const LIST_MAX_LIMIT = 200;

export interface ListPublishedPagesInput extends ListQueryParams {
  user: PublishUser;
  mine?: boolean;
  sourceArtifactId?: string;
  sourceMessageId?: string;
  /** With a source: also the caller's page of it that became an official post, while they may publish it. */
  includeConverted?: boolean;
  facets?: boolean;
  limit?: number;
  skip?: number;
}

export interface ListPublishedPagesResult {
  items: PublishedPageRecord[];
  total: number;
  limit: number;
  skip: number;
  /** Skip value of the next page, or null on the last one. */
  nextSkip: number | null;
  facets: {
    kind: Record<string, number>;
    visibility: Record<string, number>;
    gate: Record<string, number>;
    comments: number;
    tag: Record<string, number>;
  };
}

// Other owners' rows keep only these display fields; a field added to the projection stays
// owner/admin-only unless listed here.
const NON_OWNER_VISIBLE_FIELDS = [
  '_id',
  'publicId',
  'tier',
  'slug',
  'title',
  'description',
  'tags',
  'visibility',
  'commentPolicy',
  'discoverable',
  'size',
  'publishedAt',
  'updatedAt',
  'viewCount',
  'versionsCount',
] as const;

/** The owner's 7-day view trend and last view, as the artifact list's live state carries them. */
function viewTrend(dailyViews: unknown, lastViewedAt: unknown, now: Date) {
  return {
    viewsLast7Days: viewsForLastDays(
      Array.isArray(dailyViews) ? (dailyViews as DailyViewBucket[]) : undefined,
      now,
      ARTIFACT_VIEW_TREND_DAYS
    ),
    lastViewedAt: lastViewedAt instanceof Date ? lastViewedAt.toISOString() : null,
  };
}

export async function listPublishedPages(input: ListPublishedPagesInput): Promise<ListPublishedPagesResult> {
  const { user, sourceArtifactId, sourceMessageId, mine = false, facets: wantFacets = false } = input;
  const userId = String(user.id);
  const isAdmin = !!user.isAdmin;

  const scope: Record<string, unknown> = { deletedAt: null };
  // Owner-scoped: every row is the caller's own live page.
  const ownerScoped = Boolean(sourceArtifactId || sourceMessageId || mine);
  if (ownerScoped) {
    // Every owner-scoped lookup lists only pages the caller still holds. A by-source lookup finds the caller's
    // own page to update, so it leaves official posts out unless the caller asks for converted
    // ones; `mine` lists them, marked by `publishedAs`.
    Object.assign(
      scope,
      sourceArtifactId || sourceMessageId
        ? input.includeConverted
          ? {
              ownerId: userId,
              $and: [
                await heldPublicationsFilter(userId),
                { $or: [{ publishedAs: { $ne: 'organization' } }, CONVERTED_PAGES] },
              ],
            }
          : await ownerLivePublicationsFilter(userId)
        : { ownerId: userId, ...(await heldPublicationsFilter(userId)) }
    );
    if (sourceArtifactId) {
      scope['source.artifactId'] = sourceArtifactId;
    } else if (sourceMessageId) {
      scope['source.kind'] = 'reply';
      scope['source.messageId'] = sourceMessageId;
    }
  } else {
    // Only the default visibility listing consults project visibility; membership rows store
    // userId (path is users.userId, not users.id).
    const [projects, organizationIds] = await Promise.all([
      Project.find({ $or: [{ userId }, { 'users.userId': userId }] })
        .select('_id')
        .lean<Array<{ _id: unknown }>>(),
      organizationRepository.findMembershipOrgIds(userId),
    ]);
    const visibilityFilter = buildListVisibilityFilter({
      userId,
      isAdmin,
      userOrganizationIds: organizationIds,
      userProjectIds: projects.map(p => String(p._id)),
    });
    if (visibilityFilter) scope.$and = [visibilityFilter];
  }

  const limit = Math.min(LIST_MAX_LIMIT, Math.max(1, input.limit ?? LIST_DEFAULT_LIMIT));
  const skip = Math.max(0, input.skip ?? 0);

  const { match, sort } = buildListQuery({
    q: input.q,
    kind: input.kind,
    visibility: input.visibility,
    gate: input.gate,
    comments: input.comments,
    tag: input.tag,
    sort: input.sort,
  });
  // versionsCount/titleSort must precede $sort only when a sort orders by them; otherwise they are
  // computed after $limit so the $size runs on one page rather than the whole scope.
  const sortNeedsDerived = 'versionsCount' in sort || 'titleSort' in sort;
  const derived = {
    versionsCount: { $size: { $ifNull: ['$versions', []] } },
    titleSort: { $toLower: '$title' },
  };

  // Authorization and caller narrowing share ONE leading $match so an index can serve it (Mongo does
  // not use indexes inside $facet). $and, never a spread: a narrowing key clobbering the visibility
  // clause would widen the authorized set.
  const narrowed = Object.keys(match).length ? { $and: [scope, match] } : scope;
  // Browse listing only; applied before paging so total, skip and limit count the rows the page shows.
  const browse = !sourceArtifactId && !sourceMessageId && !mine;
  const ownerGate = browse && !isAdmin ? await excludeNonLiveOwners(narrowed, userId) : null;
  const filter = ownerGate ? { $and: [narrowed, ownerGate] } : narrowed;

  const [result] = await PublishedArtifact.aggregate([
    { $match: filter },
    ...(sortNeedsDerived ? [{ $addFields: derived }] : []),
    {
      $facet: {
        rows: [
          { $sort: sort },
          { $skip: skip },
          { $limit: limit },
          ...(sortNeedsDerived ? [] : [{ $addFields: derived }]),
          // searchTerms only for the owner's own pages (Page settings shows the top places) and admins.
          {
            $project: {
              ...pageRowProjection({ withSearchTerms: ownerScoped || isAdmin }),
              // Owner-scoped only, and reduced to the 7-day series below: raw buckets never leave the server.
              ...(ownerScoped ? { dailyViews: 1, lastViewedAt: 1 } : {}),
            },
          },
        ],
        total: [{ $count: 'n' }],
      },
    },
  ]);

  // Facet counts are their own aggregation over `scope` alone, without the caller's narrowing, so a
  // chip keeps its count after you click it. Owner-scoped listings only: they are group-bys with no
  // allowDiskUse over everything an admin can see.
  const [facetResult] =
    wantFacets && mine
      ? await PublishedArtifact.aggregate([
          { $match: scope },
          {
            $facet: {
              byKind: [{ $group: { _id: '$source.kind', n: { $sum: 1 } } }],
              byVisibility: [{ $group: { _id: '$visibility', n: { $sum: 1 } } }],
              byGate: [{ $group: { _id: { $ifNull: ['$accessGate.kind', 'none'] }, n: { $sum: 1 } } }],
              withComments: [{ $match: { commentPolicy: { $in: ['open', 'restricted'] } } }, { $count: 'n' }],
              // Capped: the full vocabulary is available from GET /api/publish/tags.
              byTag: [
                { $unwind: '$tags' },
                { $group: { _id: '$tags', n: { $sum: 1 } } },
                { $sort: { n: -1, _id: 1 } },
                { $limit: 24 },
              ],
            },
          },
        ])
      : [undefined];

  const buckets = (rows: Array<{ _id: unknown; n: number }> | undefined): Record<string, number> =>
    (rows ?? []).reduce<Record<string, number>>((acc, r) => {
      if (r._id != null) acc[String(r._id)] = r.n;
      return acc;
    }, {});

  const now = new Date();
  const rows = await Promise.all(
    ((result?.rows ?? []) as Array<Record<string, unknown>>).map(async ({ dailyViews, lastViewedAt, ...raw }) => {
      const finished = finishPageRow(raw);
      const { thumbnailKey } = finished;
      const row: PublishedPageRecord = ownerScoped
        ? { ...finished.row, ...viewTrend(dailyViews, lastViewedAt, now) }
        : finished.row;
      // Thumbnails are owner-only: signed for the caller's own rows on `mine`, nowhere else.
      if (!mine || row.ownerId !== userId || typeof row.publicId !== 'string' || !thumbnailKey) return row;
      const thumbnailUrl = await signOwnerThumbnailUrl(row.publicId, thumbnailKey);
      return thumbnailUrl ? { ...row, thumbnailUrl } : row;
    })
  );
  const items = isAdmin
    ? rows
    : rows.map(row => {
        if (row.ownerId === userId) return row;
        const trimmed: PublishedPageRecord = {};
        for (const field of NON_OWNER_VISIBLE_FIELDS) {
          if (field in row) trimmed[field] = row[field];
        }
        return trimmed;
      });

  const total: number = result?.total?.[0]?.n ?? 0;
  return {
    items,
    total,
    limit,
    skip,
    nextSkip: skip + limit < total ? skip + limit : null,
    facets: {
      kind: buckets(facetResult?.byKind),
      visibility: buckets(facetResult?.byVisibility),
      gate: buckets(facetResult?.byGate),
      comments: facetResult?.withComments?.[0]?.n ?? 0,
      tag: buckets(facetResult?.byTag),
    },
  };
}
