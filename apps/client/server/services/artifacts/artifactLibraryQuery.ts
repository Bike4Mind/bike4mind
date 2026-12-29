import {
  ARTIFACT_LIST_FILE_TYPE,
  ARTIFACT_LIST_REPLY_TYPE,
  ArtifactAccessLevelSchema,
  type ArtifactAccessGateKind,
  type ArtifactAccessLevel,
  type ArtifactLibraryPage,
  type ArtifactListFacets,
  type ArtifactPageOrphanReason,
  type DailyViewBucket,
  type IArtifactDocument,
  type PublishScopeTier,
  type PublishVisibility,
} from '@bike4mind/common';
import { Artifact } from '@bike4mind/database/models/content/ArtifactModel';
import { PublishedArtifact } from '@bike4mind/database/models/content/PublishedArtifactModel';
import type { artifactService } from '@bike4mind/services';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import type { PipelineStage } from 'mongoose';
// Sibling files, not the publish barrel, which loads the @bike4mind/database root.
import { finishPageRow, pageRowProjection } from '../publish/ownerPageRow';
import { ownerLivePublicationsFilter } from '../publish/publicationControl';
import { signOwnerThumbnailUrl } from '../publish/thumbnailUrl';
import { toLiveState } from './artifactListReaders';

/**
 * Backs artifactService.list with `includePages`: the owner's artifacts plus their live pages that
 * have no live artifact row, as ONE aggregation on the artifacts collection. Live is
 * ownerLivePublicationsFilter, the same predicate the Live Artifacts list uses.
 */

type ArtifactLibraryQuery = artifactService.ArtifactLibraryQuery;
type ArtifactLibraryQueryInput = artifactService.ArtifactLibraryQueryInput;
type ArtifactLibraryEntry = artifactService.ArtifactLibraryEntry;

const ACCESS_LEVELS = ArtifactAccessLevelSchema.options;

// An aggregate ignores `select: false`, so the artifact rows drop those paths themselves, as the
// plain list's find() does.
const UNSELECTED_ARTIFACT_PATHS = Object.entries(Artifact.schema.paths)
  .filter(([, schemaType]) => schemaType.options?.select === false)
  .map(([path]) => path);

/** toArtifactAccessLevel as an expression: a gate outranks visibility. */
const ACCESS_LEVEL_EXPR = { $ifNull: ['$accessGate.kind', '$visibility'] };

/** A live page as the artifact row's `$lookup` projects it; the gate KIND only, never its hash. */
type LivePageRow = {
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  visibility: PublishVisibility;
  gateKind?: ArtifactAccessGateKind | null;
  viewCount?: number;
  dailyViews?: DailyViewBucket[];
  lastViewedAt?: Date | null;
  publishedAt?: Date | null;
  thumbnailKey?: string | null;
  listedInExplore?: boolean;
  listedForTeam?: boolean;
};

const LIVE_PAGE_PROJECTION = {
  _id: 0,
  publicId: 1,
  tier: 1,
  scopeId: 1,
  slug: 1,
  visibility: 1,
  viewCount: 1,
  dailyViews: 1,
  lastViewedAt: 1,
  publishedAt: 1,
  gateKind: '$accessGate.kind',
  thumbnailKey: '$thumbnail.key',
  access: ACCESS_LEVEL_EXPR,
  listedInExplore: 1,
  listedForTeam: 1,
};

const PAGE_ROW_TYPE_EXPR = {
  $switch: {
    branches: [
      { case: { $eq: ['$source.kind', 'reply'] }, then: ARTIFACT_LIST_REPLY_TYPE },
      { case: { $eq: ['$source.kind', 'fabfile'] }, then: ARTIFACT_LIST_FILE_TYPE },
    ],
    default: { $ifNull: ['$source.artifactType', 'html'] },
  },
};

const ORPHAN_REASON_EXPR = {
  $cond: [
    { $ne: ['$source.kind', 'bundle'] },
    null,
    {
      $cond: [
        { $and: [{ $eq: [{ $type: '$source.artifactId' }, 'string'] }, { $ne: ['$source.artifactId', ''] }] },
        'deletedArtifact' satisfies ArtifactPageOrphanReason,
        'uploadedDirectly' satisfies ArtifactPageOrphanReason,
      ],
    },
  ],
};

/** Fields every row carries for the merged sort and filters; stripped before the row is returned. */
type MergeFields = { rowKind: 'artifact' | 'page'; isLive: boolean; accessLevels: ArtifactAccessLevel[] };

/**
 * Live pages with no live artifact row: replies, files, and bundles whose artifact is not in the
 * owner's library (deleted, never existed, or uploaded directly). A bundle whose artifact is still
 * there is live through that artifact and shows under its row instead.
 */
function pageRowsPipeline(
  ownerId: string,
  livePageFilter: Record<string, unknown>,
  search: string | undefined
): PipelineStage.UnionWithPipelineStage[] {
  return [
    {
      $match: {
        $and: [
          livePageFilter,
          { 'source.kind': { $in: ['bundle', 'reply', 'fabfile'] } },
          // `$text` is only allowed as the first stage of the outer pipeline, so page rows search
          // their title with a case-insensitive substring instead.
          ...(search ? [{ title: { $regex: escapeRegex(search), $options: 'i' } }] : []),
        ],
      },
    },
    {
      $lookup: {
        from: Artifact.collection.name,
        localField: 'source.artifactId',
        foreignField: 'id',
        pipeline: [{ $match: { userId: ownerId, deletedAt: null } }, { $limit: 1 }, { $project: { _id: 1 } }],
        as: 'libraryArtifact',
      },
    },
    { $match: { $or: [{ 'source.kind': { $ne: 'bundle' } }, { libraryArtifact: { $size: 0 } }] } },
    { $addFields: { versionsCount: { $size: { $ifNull: ['$versions', []] } } } },
    {
      $project: {
        ...pageRowProjection({ withSearchTerms: true }),
        // The live state's trend, not part of the page-settings row: stripped in toPageEntry.
        dailyViews: 1,
        lastViewedAt: 1,
        rowKind: { $literal: 'page' },
        isLive: { $literal: true },
        id: '$publicId',
        type: PAGE_ROW_TYPE_EXPR,
        createdAt: { $ifNull: ['$publishedAt', '$createdAt'] },
        accessLevels: [ACCESS_LEVEL_EXPR],
        orphanReason: ORPHAN_REASON_EXPR,
      },
    },
  ];
}

/** The pipeline behind listLibrary. Exported for the explain() check in its test. */
export async function buildLibraryPipeline(input: ArtifactLibraryQueryInput): Promise<PipelineStage[]> {
  const { ownerId, artifactFilter, types, search, liveStatus, access, includePageRows, facets } = input;
  const livePageFilter = await ownerLivePublicationsFilter(ownerId);
  const typeMatch = types ? { type: { $in: types } } : {};
  const narrow = {
    ...typeMatch,
    ...(liveStatus ? { isLive: liveStatus === 'live' } : {}),
    ...(access ? { accessLevels: { $in: access } } : {}),
  };
  // Page rows are always live, so a not-published listing needs them only for the facet counts.
  const unionPages = includePageRows && (facets || liveStatus !== 'notPublished');
  const direction = input.sortOrder === 'asc' ? 1 : -1;
  const sortKey = input.sortBy === 'title' ? 'titleSort' : input.sortBy;

  // Indexes serve only the leading $match (Mongo uses none inside $facet), so the type narrows
  // there too when no type facet needs the untyped rows.
  const leadingMatch = types && !facets ? { ...artifactFilter, ...typeMatch } : artifactFilter;

  const facetStages: Record<string, PipelineStage.FacetPipelineStage[]> = {
    rows: [
      { $match: narrow },
      // Case-insensitive, so artifact and page titles interleave as a reader expects.
      ...(input.sortBy === 'title' ? [{ $addFields: { titleSort: { $toLower: { $ifNull: ['$title', ''] } } } }] : []),
      // Live first across pages; `_id` breaks ties so offset paging never repeats or skips a row.
      { $sort: { isLive: -1, [sortKey]: direction, _id: direction } },
      { $skip: input.offset },
      { $limit: input.limit },
    ],
    total: [{ $match: narrow }, { $count: 'n' }],
  };
  if (facets) {
    // Same rule as the plain list's countFacets: the status and access chips ignore the status and
    // access filters; the type chips also ignore the type filter.
    facetStages.counts = [
      { $match: typeMatch },
      { $group: { _id: null, all: { $sum: 1 }, live: { $sum: { $cond: ['$isLive', 1, 0] } } } },
    ];
    facetStages.byAccess = [
      { $match: typeMatch },
      // A row counts once per level, however many of its pages share it.
      { $project: { level: { $setUnion: ['$accessLevels', []] } } },
      { $unwind: '$level' },
      { $group: { _id: '$level', n: { $sum: 1 } } },
    ];
    facetStages.byType = [{ $group: { _id: '$type', n: { $sum: 1 } } }];
  }

  return [
    { $match: leadingMatch },
    ...(UNSELECTED_ARTIFACT_PATHS.length > 0 ? [{ $unset: UNSELECTED_ARTIFACT_PATHS }] : []),
    {
      $lookup: {
        from: PublishedArtifact.collection.name,
        localField: 'id',
        foreignField: 'source.artifactId',
        pipeline: [
          { $match: livePageFilter },
          { $sort: { publishedAt: -1, _id: -1 } },
          { $project: LIVE_PAGE_PROJECTION },
        ],
        as: 'livePages',
      },
    },
    {
      $addFields: {
        rowKind: { $literal: 'artifact' },
        isLive: { $gt: [{ $size: '$livePages' }, 0] },
        accessLevels: '$livePages.access',
      },
    },
    ...(unionPages
      ? [
          {
            $unionWith: {
              coll: PublishedArtifact.collection.name,
              pipeline: pageRowsPipeline(ownerId, livePageFilter, search),
            },
          },
        ]
      : []),
    { $facet: facetStages },
  ];
}

type Bucket = { _id: unknown; n: number };
type LibraryFacetResult = {
  rows: Array<Record<string, unknown>>;
  total: Array<{ n: number }>;
  counts?: Array<{ all: number; live: number }>;
  byAccess?: Bucket[];
  byType?: Bucket[];
};

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value ?? '');
}

function buckets(rows: Bucket[] | undefined): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows ?? []) {
    if (row._id != null) counts[String(row._id)] = row.n;
  }
  return counts;
}

function toFacets(result: LibraryFacetResult): ArtifactListFacets {
  const { all = 0, live = 0 } = result.counts?.[0] ?? {};
  const access = buckets(result.byAccess);
  return {
    all,
    live,
    notPublished: all - live,
    byAccess: Object.fromEntries(ACCESS_LEVELS.map(level => [level, access[level] ?? 0])) as Record<
      ArtifactAccessLevel,
      number
    >,
    byType: buckets(result.byType),
  };
}

async function toArtifactEntry(raw: Record<string, unknown>): Promise<ArtifactLibraryEntry> {
  const { livePages, isLive: _isLive, accessLevels: _levels, titleSort: _titleSort, rowKind: _kind, ...doc } = raw;
  const pages = (livePages ?? []) as LivePageRow[];
  const newest = pages[0];
  // Hydrated so the row has the same shape (virtuals included) as the plain list's find().toObject().
  const artifact = Artifact.hydrate(doc).toObject() as IArtifactDocument;
  if (!newest) return { ...artifact, rowKind: 'artifact', live: null };
  const thumbnailUrl = newest.thumbnailKey ? await signOwnerThumbnailUrl(newest.publicId, newest.thumbnailKey) : null;
  return {
    ...artifact,
    rowKind: 'artifact',
    live: toLiveState({ ...newest, gateKind: newest.gateKind ?? null }, pages.length, thumbnailUrl ?? null),
  };
}

async function toPageEntry(raw: Record<string, unknown>): Promise<ArtifactLibraryEntry> {
  const {
    rowKind: _kind,
    isLive: _isLive,
    accessLevels: _levels,
    titleSort: _titleSort,
    id,
    type,
    createdAt,
    orphanReason,
    dailyViews,
    lastViewedAt,
    ...pageFields
  } = raw;
  const { row, thumbnailKey } = finishPageRow(pageFields);
  // The shape is pageRowProjection's, the same row listPublishedPages returns to its owner.
  const projected = row as unknown as LivePageRow & { title: string; updatedAt?: Date; publishedAt?: Date };
  const thumbnailUrl = thumbnailKey ? ((await signOwnerThumbnailUrl(projected.publicId, thumbnailKey)) ?? null) : null;
  const page = {
    ...row,
    publishedAt: projected.publishedAt ? toIso(projected.publishedAt) : undefined,
    updatedAt: projected.updatedAt ? toIso(projected.updatedAt) : undefined,
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
  } as unknown as ArtifactLibraryPage;

  return {
    rowKind: 'page',
    id: String(id),
    type: String(type),
    title: projected.title,
    createdAt: toIso(createdAt),
    updatedAt: toIso(projected.updatedAt ?? createdAt),
    live: toLiveState(
      {
        ...projected,
        gateKind: projected.gateKind ?? null,
        dailyViews: dailyViews as DailyViewBucket[] | undefined,
        lastViewedAt: lastViewedAt as Date | null | undefined,
      },
      1,
      thumbnailUrl
    ),
    page,
    orphanReason: (orphanReason ?? null) as ArtifactPageOrphanReason | null,
  };
}

export const artifactLibraryQuery: ArtifactLibraryQuery = {
  async listLibrary(input) {
    const [result] = await Artifact.aggregate<LibraryFacetResult>(await buildLibraryPipeline(input));
    const rawRows = result?.rows ?? [];
    const rows = await Promise.all(
      rawRows.map(raw => ((raw as Partial<MergeFields>).rowKind === 'page' ? toPageEntry(raw) : toArtifactEntry(raw)))
    );
    return {
      rows,
      total: result?.total?.[0]?.n ?? 0,
      ...(input.facets && result ? { facets: toFacets(result) } : {}),
    };
  },

  async countArtifactsByType(filter) {
    const rows = await Artifact.aggregate<Bucket>([{ $match: filter }, { $group: { _id: '$type', n: { $sum: 1 } } }]);
    return buckets(rows);
  },
};
