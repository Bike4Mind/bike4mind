import { z } from 'zod';
import { DATA_LAKE_STATUSES } from '../types/entities/DataLakeTypes';
import { LAKE_ACCESS_REASONS, MAX_LAKE_FILE_TAG_NAME_LENGTH, MAX_TAXONOMY_TAGS } from '../constants/dataLakes';
import { PaginationQuerySchema, paginatedResponseSchema } from './pagination';
import { FileSummarySchema } from './publicFile';
import { LAKE_FEED_DEFAULT_LIMIT, LAKE_FEED_MAX_LIMIT } from '../types/entities/LakeFeedTypes';
import { PUBLIC_LAKES_LIST_DESCRIPTION, PublicLakeScopeSchema } from './publicLakes';

/**
 * Wire schemas for the public `/api/v1/data-lakes/*` contracts
 * (api-contract/contracts/dataLakes.contract.ts). Deliberately narrower than the SPA's data-lake
 * payloads: a field published here can be added to later but never removed, so only what an
 * integrator needs to find a lake, manage its membership and search it is on the wire.
 *
 * Imported directly (never through the schemas barrel) by the contract and OpenAPI layers, so keep
 * this file free of `@bike4mind/*` imports - the CI spec job loads it without building anything.
 */

export const DataLakeResourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  /**
   * The value to pass in a session's `lakeScope`. Not derivable from `slug` + `organization_id`: a
   * lake moved into an org keeps the `datalake:<slug>` tag it was created with.
   */
  datalake_tag: z.string(),
  description: z.string().nullable(),
  organization_id: z.string().nullable(),
  is_public: z.boolean(),
  /** A lake built into the platform: readable like any other, but read-only for every caller. */
  built_in: z.boolean(),
  can_manage: z
    .boolean()
    .describe(
      'True when the caller can manage research, proposals and settings on this lake. False for a lake the caller can only read, and for built-in lakes. Research routes answer 403 when this is false.'
    ),
  status: z.enum(DATA_LAKE_STATUSES),
  file_count: z.number().int().nonnegative(),
  total_size_bytes: z.number().nonnegative(),
  last_sync_at: z.string().nullable(),
  created_at: z.string().nullable(),
  updated_at: z.string().nullable(),
  access_reason: z
    .enum(LAKE_ACCESS_REASONS)
    .describe(
      'Why the caller can reach this lake, the first that applies in this order: `owner`, `manager`, `organization` (through their organization), `shared` (an access grant), `tag` (they hold its access tag or entitlement), `followed` (a public lake they follow), `public` (a public lake they do not follow). `followed` appears only on deployments where following is enabled.'
    ),
  is_followed: z
    .boolean()
    .optional()
    .describe('Whether the caller follows this lake. Present only on deployments where following is enabled.'),
});
export type DataLakeResource = z.infer<typeof DataLakeResourceSchema>;

export const ListDataLakesQuerySchema = PaginationQuerySchema.extend({
  public_lakes: PublicLakeScopeSchema.default('all').describe(PUBLIC_LAKES_LIST_DESCRIPTION),
});
export type ListDataLakesQuery = z.infer<typeof ListDataLakesQuerySchema>;

export const ListDataLakesResponseSchema = paginatedResponseSchema(DataLakeResourceSchema);
export type ListDataLakesResponse = z.infer<typeof ListDataLakesResponseSchema>;

/** The caller's follow state for one lake after a follow or unfollow. */
export const DataLakeFollowResponseSchema = z.object({
  lake_id: z.string(),
  followed: z.boolean(),
});
export type DataLakeFollowResponse = z.infer<typeof DataLakeFollowResponseSchema>;

/**
 * One public lake in the discovery catalog. The owner is a display name only, never an email: the
 * catalog is readable across organizations.
 */
export const PublicDataLakeCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  owner_display_name: z.string().nullable(),
  file_count: z.number().int().nonnegative(),
  total_size_bytes: z.number().nonnegative(),
  is_own: z.boolean(),
  can_manage: z.boolean(),
  last_updated_at: z.string().nullable(),
  trusted_sites: z
    .array(z.string())
    .optional()
    .describe(
      "Up to 3 Always use sites from the lake's research configs. Present only on deployments where following is enabled."
    ),
  follower_count: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('How many users follow the lake. Present only on deployments where following is enabled.'),
  is_followed: z
    .boolean()
    .optional()
    .describe('Whether the caller follows the lake. Present only on deployments where following is enabled.'),
});
export type PublicDataLakeCard = z.infer<typeof PublicDataLakeCardSchema>;

/** The catalog pages at most 50 lakes at a time, below the shared 100 cap. */
export const ListPublicDataLakesQuerySchema = PaginationQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(50).default(25),
  search: z.string().min(1).max(200).optional().describe('Matches lake names and descriptions, ignoring case.'),
});
export type ListPublicDataLakesQuery = z.infer<typeof ListPublicDataLakesQuerySchema>;

export const ListPublicDataLakesResponseSchema = paginatedResponseSchema(PublicDataLakeCardSchema);
export type ListPublicDataLakesResponse = z.infer<typeof ListPublicDataLakesResponseSchema>;

/** `id` is a lake id or its slug; an unknown value of either shape is a 404, never a 422. */
export const DataLakeIdParamSchema = z.object({
  id: z.string().min(1),
});

/**
 * `file_id` is a plain string here on purpose: a malformed id must answer 404 (CONVENTIONS.md
 * status table), and a path-param schema failure would answer 422. The handler 404s a non-ObjectId.
 */
export const DataLakeFileParamSchema = z.object({
  id: z.string().min(1),
  file_id: z.string().min(1),
});

/**
 * Ingestion vocabulary for a lake member. Must stay in step with `classifyIngestionStatus` in
 * b4m-core/services (dataLakeService/retrievalUnavailable.ts), which derives it from the same
 * predicates semantic search uses to withhold a file as indexing or paused.
 */
export const DATA_LAKE_FILE_INGESTION_STATUSES = ['not_ingested', 'indexing', 'paused', 'ready', 'failed'] as const;
export type DataLakeFileIngestionStatus = (typeof DATA_LAKE_FILE_INGESTION_STATUSES)[number];

export const DataLakeFileResponseSchema = z.object({
  lake_id: z.string(),
  file_id: z.string(),
  file_name: z.string(),
  ingestion_status: z.enum(DATA_LAKE_FILE_INGESTION_STATUSES),
  chunk_count: z.number().int().nonnegative(),
  vectorized_chunk_count: z.number().int().nonnegative(),
  error: z.string().nullable(),
});
export type DataLakeFileResponse = z.infer<typeof DataLakeFileResponseSchema>;

/** A lake member in the list: the file summary (no download URL) plus its ingestion status. */
export const DataLakeFileListItemSchema = FileSummarySchema.extend({
  ingestion_status: z.enum(DATA_LAKE_FILE_INGESTION_STATUSES),
});
export type DataLakeFileListItem = z.infer<typeof DataLakeFileListItemSchema>;

export const ListDataLakeFilesResponseSchema = paginatedResponseSchema(DataLakeFileListItemSchema);
export type ListDataLakeFilesResponse = z.infer<typeof ListDataLakeFilesResponseSchema>;

/** The feed serves at most `LAKE_FEED_MAX_LIMIT` items a page, so its `limit` is narrower than the default. */
export const ListDataLakeFeedQuerySchema = PaginationQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(LAKE_FEED_MAX_LIMIT).default(LAKE_FEED_DEFAULT_LIMIT),
});
export type ListDataLakeFeedQuery = z.infer<typeof ListDataLakeFeedQuerySchema>;

const DataLakeFeedFileAddedSchema = z.object({
  type: z.literal('file_added'),
  id: z.string(),
  at: z.string(),
  file_id: z.string(),
  file_name: z.string(),
  mime_type: z.string().nullable(),
  source: z
    .object({
      host: z.string().nullable(),
      found_by_research: z.boolean(),
    })
    .nullable(),
});

const DataLakeFeedRunFinishedSchema = z.object({
  type: z.literal('run_finished'),
  id: z.string(),
  at: z.string().describe('When the run finished.'),
  added_count: z.number().int().nonnegative(),
});

export const DataLakeFeedItemSchema = z.discriminatedUnion('type', [
  DataLakeFeedFileAddedSchema,
  DataLakeFeedRunFinishedSchema,
]);
export type DataLakeFeedItem = z.infer<typeof DataLakeFeedItemSchema>;

export const ListDataLakeFeedResponseSchema = paginatedResponseSchema(DataLakeFeedItemSchema);
export type ListDataLakeFeedResponse = z.infer<typeof ListDataLakeFeedResponseSchema>;

export const DataLakeFileMembershipResponseSchema = z.object({
  lake_id: z.string(),
  file_id: z.string(),
  file_count: z.number().int().nonnegative(),
  total_size_bytes: z.number().nonnegative(),
});
export type DataLakeFileMembershipResponse = z.infer<typeof DataLakeFileMembershipResponseSchema>;

export const DataLakeSearchRequestSchema = z.object({
  query: z.string().min(1).max(4000),
  top_k: z.number().int().min(1).max(100).default(10),
  min_score: z.number().min(-1).max(1).default(0),
  // Bounds match the taxonomy write path (schemas/dataLake.ts) so a search request can never
  // exceed what a lake's own tags could carry.
  tags: z.array(z.string().min(1).max(MAX_LAKE_FILE_TAG_NAME_LENGTH)).max(MAX_TAXONOMY_TAGS).optional(),
});
export type DataLakeSearchRequest = z.infer<typeof DataLakeSearchRequestSchema>;

export const DataLakeSearchResponseSchema = z.object({
  results: z.array(
    z.object({
      chunk_id: z.string(),
      file_id: z.string(),
      file_name: z.string(),
      chunk_text: z.string(),
      score: z.number(),
    })
  ),
  embedding_model: z.string(),
  partial_results: z.boolean(),
  retrieval_unavailable: z.object({
    indexing_files: z.number().int().nonnegative(),
    paused_files: z.number().int().nonnegative(),
  }),
});
export type DataLakeSearchResponse = z.infer<typeof DataLakeSearchResponseSchema>;

// Moved to ./chat beside the other shared error envelopes; re-exported for existing importers.
export { ProviderNotConfiguredErrorSchema } from './chat';
