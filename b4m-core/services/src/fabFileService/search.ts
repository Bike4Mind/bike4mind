import {
  FAB_FILE_TYPE_FILTERS,
  FavoriteDocumentType,
  IFabFileRepository,
  IFavoriteRepository,
  IProjectRepository,
  type DataLakeMembershipScope,
} from '@bike4mind/common';
import { z } from 'zod';
import { generateSignedUrl, GetFabFileAdapter } from './get';

// `GET /api/files` has no contract, so this schema's request quirks (all-or-nothing nested
// objects, coerced booleans, the 20-value `[]` limit) are mirrored in the "List Files" section of
// apps/client/app/components/admin/content/apiReferenceContent.ts - keep both in sync and drop
// that section once a files contract lands.
const searchFabFilesSchema = z.object({
  // Trimmed so a pasted ' pdf ' matches like 'pdf', and a spaces-only query lists everything.
  search: z.string().trim().optional(),
  filters: z
    .object({
      tags: z.array(z.string()).optional(),
      type: z.enum(FAB_FILE_TYPE_FILTERS).optional(),
      shared: z.coerce.boolean().optional(), // Indicates if the user is searching for shared files
      curated: z.coerce.boolean().optional(), // Indicates if the user is searching for curated notebook files
      // Strict, unlike the two above: z.coerce.boolean() reads the query string 'false' as true.
      generated: z.union([z.boolean(), z.enum(['true', 'false']).transform(value => value === 'true')]).optional(),
      // The complement of `generated`: only files no generation tool saved. Strict for the same reason.
      uploaded: z.union([z.boolean(), z.enum(['true', 'false']).transform(value => value === 'true')]).optional(),
      // Exact `sourceMetadata.generation.modelId` of a generated file.
      model: z.string().min(1).optional(),
      // Only files the caller starred (a Favorite of documentType files). Strict for the same reason.
      starred: z.union([z.boolean(), z.enum(['true', 'false']).transform(value => value === 'true')]).optional(),
      // Owner-only: the route drops the shared/data-lake scope for it (apps/client/pages/api/files/search.ts),
      // so the query takes its owner-only branch. Strict for the same reason as `generated`.
      owned: z.union([z.boolean(), z.enum(['true', 'false']).transform(value => value === 'true')]).optional(),
      projectId: z.string().optional(),
      ids: z.array(z.string()).optional(),
    })
    .optional(),
  pagination: z
    .object({
      page: z.coerce.number(),
      limit: z.coerce.number(),
    })
    .optional(),
  order: z
    .object({
      by: z.enum(['createdAt', 'fileName', 'fileSize']),
      direction: z.enum(['asc', 'desc']),
    })
    .optional(),
  // Presentation only. Everything that decides WHICH files the caller may see lives in
  // SearchFabFilesServerOptions below, out of reach of request input.
  options: z
    .object({
      textSearch: z.coerce.boolean().optional(),
      excludeContent: z.coerce.boolean().optional(),
    })
    .optional(),
});

export type SearchFabFilesParameters = z.infer<typeof searchFabFilesSchema>;

type SearchFabFilesAdapters = GetFabFileAdapter & {
  db: GetFabFileAdapter['db'] & {
    fabFiles: IFabFileRepository;
    projects: IProjectRepository;
    /** Only needed to answer `filters.starred`; a caller that never offers stars may omit it. */
    favorites?: Pick<IFavoriteRepository, 'find'>;
  };
};

const DEFAULT_PAGE_LIMIT = 20;

/**
 * Every option that widens WHICH files the search may return. All of it is supplied by the SERVER,
 * deliberately outside `SearchFabFilesParameters`: that type is zod-parsed from request input, and
 * each field below reaches an arm of `buildOwnershipConditions` that relaxes ownership. Routing any
 * of it through the parsed params lets a caller name a scope and read files it does not own -
 * `dataLakeTagPrefixes` in particular is an un-ANDed bypass arm that must only ever come from the
 * hardcoded DATA_LAKES registry. A separate argument keeps the whole set un-forgeable.
 *
 * `lakeMemberships` additionally names, per lake, the user whose OWNED files that lake's prefix arm
 * matches, so a forged value would name any user; `restrictToDataLake` DROPS the ownership arms
 * entirely.
 */
export interface SearchFabFilesServerOptions {
  includeShared?: boolean;
  userGroups?: string[];
  dataLakeTags?: string[];
  dataLakeTagPrefixes?: string[];
  restrictToDataLake?: boolean;
  lakeMemberships?: DataLakeMembershipScope[];
  /**
   * Narrow to the lake members carrying no tag under ANY of these prefixes - the "Uncategorized"
   * bucket. Server-supplied with the rest of the scope because it only means "one lake's bucket"
   * next to the `restrictToDataLake` + lake arms that fix the population; alone it would narrow
   * the caller's whole file list instead.
   */
  lacksContentPrefixTags?: string[];
}

export const search = async (
  userId: string,
  params: SearchFabFilesParameters,
  { db, storage }: SearchFabFilesAdapters,
  serverOptions?: SearchFabFilesServerOptions
) => {
  const { search = '', filters, pagination, order, options } = searchFabFilesSchema.parse(params);
  const { tags = [], type, shared, curated, generated, uploaded, model } = filters || {};
  const { page = 1, limit = DEFAULT_PAGE_LIMIT } = pagination || {};
  const { by = 'fileName', direction = 'asc' } = order || {};
  // Anything a client sent under a scope key was dropped by the parse above (the schema no longer
  // declares those keys and is not strict, so a hostile value is silently ignored, not a 400).
  const { textSearch = false, excludeContent } = options || {};

  // ids / projectId express RESTRICTION ("only these files" / "only this project's files").
  // These used to feed the fileIds EXCLUSION filter, which inverted them - a project-filtered
  // search returned everything EXCEPT the project's files. Fail-closed: a project that cannot
  // be resolved (missing, or no files) restricts to [] (matches nothing) rather than falling
  // through to an unscoped search over all the user's files.
  let restrictToFileIds: string[] | undefined;

  if (filters?.ids && filters.ids.length > 0) {
    restrictToFileIds = filters.ids;
  } else if (filters?.projectId) {
    const project = await db.projects.findById(filters.projectId);
    restrictToFileIds = project ? project.fileIds : [];
  }

  // Starred narrows whatever restriction is already in force, never widens it: it only ever
  // intersects with an allow-list, and ownership/visibility still applies in the query itself.
  if (filters?.starred === true) {
    if (!db.favorites) throw new Error('fabFilesService.search: filters.starred needs the favorites adapter');
    const favorites = await db.favorites.find({ userId, documentType: FavoriteDocumentType.Files });
    const starredIds = new Set(favorites.map(favorite => favorite.documentId));
    restrictToFileIds = restrictToFileIds ? restrictToFileIds.filter(id => starredIds.has(id)) : [...starredIds];
  }

  const fabFiles = await db.fabFiles.search(
    userId,
    search,
    { tags, type, shared, curated, generated, uploaded, generationModelId: model, restrictToFileIds },
    { page, limit },
    {
      by,
      direction,
    },
    {
      textSearch,
      excludeContent,
      includeShared: serverOptions?.includeShared ?? false,
      userGroups: serverOptions?.userGroups,
      dataLakeTags: serverOptions?.dataLakeTags,
      dataLakeTagPrefixes: serverOptions?.dataLakeTagPrefixes,
      restrictToDataLake: serverOptions?.restrictToDataLake,
      lakeMemberships: serverOptions?.lakeMemberships,
      lacksContentPrefixTags: serverOptions?.lacksContentPrefixTags,
    }
  );

  const result = await Promise.all(
    fabFiles.data.map(async fabFile => {
      const res = await generateSignedUrl(fabFile, { db, storage });
      return res;
    })
  );

  return {
    ...fabFiles,
    data: result,
  };
};
