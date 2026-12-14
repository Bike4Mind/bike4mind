import {
  ArtifactAccessLevelSchema,
  ArtifactListSortBySchema,
  ArtifactLiveStatusFilterSchema,
  type ArtifactAccessLevel,
  type ArtifactListFacets,
  type ArtifactListItem,
  type ArtifactListResponse,
  type ArtifactLiveState,
  type IArtifactDocument,
  type IArtifactRepository,
} from '@bike4mind/common';
import { secureParameters } from '@bike4mind/utils';
import { z } from 'zod';
import { identifierFilter } from './identifierFilter';

const listArtifactsSchema = z.object({
  /** One type, or any of several (the library's "Code" chip is code + python). */
  type: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  status: z.enum(['draft', 'review', 'published', 'archived']).optional(),
  visibility: z.enum(['private', 'project', 'organization', 'public']).optional(),
  projectId: z.string().optional(),
  sessionId: z.string().optional(),
  identifier: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  /** Rows carrying any of these tags are left out; combines with `tags` on the same field. */
  excludeTags: z.array(z.string()).optional(),
  search: z.string().optional(),
  /** Live / not published, read from the published pages, not from `status` or `visibility` above. */
  liveStatus: ArtifactLiveStatusFilterSchema.optional(),
  /** Only artifacts with a live page at this access level, or at any of these levels. */
  access: z.union([ArtifactAccessLevelSchema, z.array(ArtifactAccessLevelSchema).min(1)]).optional(),
  /** Also return the filter-chip counts. Off by default: they cost extra queries over the whole library. */
  facets: z.boolean().prefault(false),
  limit: z.number().min(1).max(100).prefault(20),
  offset: z.number().min(0).prefault(0),
  sortBy: ArtifactListSortBySchema.prefault('updatedAt'),
  sortOrder: z.enum(['asc', 'desc']).prefault('desc'),
  includeDeleted: z.boolean().prefault(false),
});

type ListArtifactsParameters = z.input<typeof listArtifactsSchema>;

/** One live published page that links back to an artifact, reduced to what the filters need. */
export type ArtifactLivePublication = { artifactId: string; access: ArtifactAccessLevel };

/** Reads live state from the published pages. Each method is a single query, whatever the input size. */
export type ArtifactLiveStateReader = {
  /** Every live page the owner holds that links back to an artifact. */
  listLivePublications(ownerId: string): Promise<ArtifactLivePublication[]>;
  /** Live state keyed by artifact id; an artifact with no live page is absent from the map. */
  findLiveStates(ownerId: string, artifactIds: string[]): Promise<Map<string, ArtifactLiveState>>;
};

/**
 * The notebooks / projects that still exist, keyed by id; a missing one is absent. The value is the
 * name, or null when `userId` cannot open that source, so its name is not disclosed. Each method is a single query.
 */
export type ArtifactSourceReader = {
  findSessionNames(userId: string, ids: string[]): Promise<Map<string, string | null>>;
  findProjectNames(userId: string, ids: string[]): Promise<Map<string, string | null>>;
};

interface ListArtifactsAdapters {
  db: {
    artifacts: IArtifactRepository;
  };
  liveState: ArtifactLiveStateReader;
  sources: ArtifactSourceReader;
}

const ACCESS_LEVELS = ArtifactAccessLevelSchema.options;

/**
 * Lists a user's artifacts with filtering, database-side sort and paging, and each row's live
 * state and source liveness. Query count is constant per page: the page and its total, plus one
 * live-state lookup and at most two source lookups for the page's rows, plus one live-page index
 * read and two library-wide reads when a live filter or facets are asked for.
 */
export const list = async (
  userId: string,
  parameters: ListArtifactsParameters,
  adapters: ListArtifactsAdapters
): Promise<ArtifactListResponse> => {
  const { db, liveState, sources } = adapters;
  const params = secureParameters(parameters, listArtifactsSchema);
  const { liveStatus, access, facets, limit, offset, sortBy, sortOrder } = params;

  const baseFilter = buildBaseFilter(userId, params);
  const needsLivePublications = liveStatus !== undefined || access !== undefined || facets;
  const livePublications = needsLivePublications ? await liveState.listLivePublications(userId) : [];

  const filter = applyLiveFilter(baseFilter, livePublications, liveStatus, access);
  const direction = sortOrder === 'asc' ? 1 : -1;
  // `_id` breaks ties so offset paging never repeats or skips rows that share a sort value.
  const sort = { [sortBy]: direction, _id: direction };

  const [artifacts, total, facetCounts] = await Promise.all([
    db.artifacts.find(filter, { sort, skip: offset, limit }),
    db.artifacts.count(filter),
    facets ? countFacets(db.artifacts, baseFilter, livePublications) : Promise.resolve(undefined),
  ]);

  const items = await attachRowState(userId, artifacts, liveState, sources);

  return {
    artifacts: items,
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + limit < total,
    },
    ...(facetCounts ? { facets: facetCounts } : {}),
  };
};

function buildBaseFilter(userId: string, params: z.output<typeof listArtifactsSchema>): Record<string, unknown> {
  const { type, status, visibility, projectId, sessionId, identifier, tags, excludeTags, search, includeDeleted } =
    params;
  const filter: Record<string, unknown> = { userId };

  if (type) filter.type = Array.isArray(type) ? { $in: type } : type;
  if (status) filter.status = status;
  if (visibility) filter.visibility = visibility;
  if (projectId) filter.projectId = projectId;
  if (sessionId) filter.sessionId = sessionId;
  if (identifier !== undefined) {
    Object.assign(filter, identifierFilter(identifier));
  }
  const tagFilter: Record<string, string[]> = {};
  if (tags && tags.length > 0) tagFilter.$in = tags;
  if (excludeTags && excludeTags.length > 0) tagFilter.$nin = excludeTags;
  if (Object.keys(tagFilter).length > 0) filter.tags = tagFilter;

  if (!includeDeleted) filter.deletedAt = null;
  if (search) filter.$text = { $search: search };

  return filter;
}

function applyLiveFilter(
  baseFilter: Record<string, unknown>,
  livePublications: ArtifactLivePublication[],
  liveStatus: z.output<typeof listArtifactsSchema>['liveStatus'],
  access: ArtifactAccessLevel | ArtifactAccessLevel[] | undefined
): Record<string, unknown> {
  if (liveStatus === undefined && access === undefined) return baseFilter;
  const accessLevels = access === undefined ? undefined : new Set(Array.isArray(access) ? access : [access]);

  if (liveStatus === 'notPublished') {
    // An access level only exists on a live page, so "not published at access X" matches nothing.
    if (access !== undefined) return { ...baseFilter, id: { $in: [] } };
    return { ...baseFilter, id: { $nin: uniqueArtifactIds(livePublications) } };
  }

  const matching = accessLevels ? livePublications.filter(p => accessLevels.has(p.access)) : livePublications;
  return { ...baseFilter, id: { $in: uniqueArtifactIds(matching) } };
}

async function countFacets(
  artifacts: IArtifactRepository,
  baseFilter: Record<string, unknown>,
  livePublications: ArtifactLivePublication[]
): Promise<ArtifactListFacets> {
  const [all, liveRows] = await Promise.all([
    artifacts.count(baseFilter),
    artifacts.find({ ...baseFilter, id: { $in: uniqueArtifactIds(livePublications) } }, { id: 1 }),
  ]);
  const liveMatchIds = new Set(liveRows.map(row => row.id));

  const accessIds = new Map<ArtifactAccessLevel, Set<string>>(ACCESS_LEVELS.map(level => [level, new Set()]));
  for (const publication of livePublications) {
    if (liveMatchIds.has(publication.artifactId)) accessIds.get(publication.access)?.add(publication.artifactId);
  }
  const byAccess = Object.fromEntries(ACCESS_LEVELS.map(level => [level, accessIds.get(level)?.size ?? 0])) as Record<
    ArtifactAccessLevel,
    number
  >;

  return { all, live: liveMatchIds.size, notPublished: all - liveMatchIds.size, byAccess };
}

async function attachRowState(
  userId: string,
  artifacts: IArtifactDocument[],
  liveState: ArtifactLiveStateReader,
  sources: ArtifactSourceReader
): Promise<ArtifactListItem[]> {
  if (artifacts.length === 0) return [];

  // Mirrors getArtifactSource on the client: a notebook wins over a project.
  const sessionIds = unique(artifacts.map(a => a.sessionId).filter(isNonEmpty));
  const projectIds = unique(
    artifacts
      .filter(a => !a.sessionId)
      .map(a => a.projectId)
      .filter(isNonEmpty)
  );

  const [liveStates, existingSessions, existingProjects] = await Promise.all([
    liveState.findLiveStates(
      userId,
      artifacts.map(a => a.id)
    ),
    sessionIds.length > 0
      ? sources.findSessionNames(userId, sessionIds)
      : Promise.resolve(new Map<string, string | null>()),
    projectIds.length > 0
      ? sources.findProjectNames(userId, projectIds)
      : Promise.resolve(new Map<string, string | null>()),
  ]);

  return artifacts.map(artifact => {
    const [names, sourceId] = artifact.sessionId
      ? [existingSessions, artifact.sessionId]
      : artifact.projectId
        ? [existingProjects, artifact.projectId]
        : [null, null];
    return {
      ...artifact,
      live: liveStates.get(artifact.id) ?? null,
      sourceExists: names && sourceId ? names.has(sourceId) : null,
      sourceName: names && sourceId ? (names.get(sourceId) ?? null) : null,
    };
  });
}

function uniqueArtifactIds(publications: ArtifactLivePublication[]): string[] {
  return unique(publications.map(p => p.artifactId));
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function isNonEmpty(value: string | undefined | null): value is string {
  return typeof value === 'string' && value.length > 0;
}
