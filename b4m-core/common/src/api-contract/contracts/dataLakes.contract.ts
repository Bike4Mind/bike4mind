import { defineEndpoint } from '../defineEndpoint';
import {
  DATA_LAKE_QUERY_API_KEY_SCOPES,
  DATA_LAKE_READ_API_KEY_SCOPES,
  DATA_LAKE_WRITE_API_KEY_SCOPES,
} from '../../constants/dataLakeApiKeyScopes';
import {
  DataLakeFollowResponseSchema,
  DataLakeFileMembershipResponseSchema,
  DataLakeFileParamSchema,
  DataLakeFileResponseSchema,
  DataLakeIdParamSchema,
  DataLakeResourceSchema,
  DataLakeSearchRequestSchema,
  DataLakeSearchResponseSchema,
  ListDataLakeFeedQuerySchema,
  ListDataLakeFeedResponseSchema,
  ListDataLakeFilesResponseSchema,
  ListDataLakesQuerySchema,
  ListDataLakesResponseSchema,
  ListPublicDataLakesQuerySchema,
  ListPublicDataLakesResponseSchema,
} from '../../schemas/dataLakePublic';
import {
  ApiErrorSchema,
  InsufficientCreditsErrorSchema,
  MeteredForbiddenErrorSchema,
  ProviderNotConfiguredErrorSchema,
  ScopeForbiddenErrorSchema,
  SPEND_FROZEN_FORBIDDEN_NOTE,
} from '../../schemas/chat';
import { PaginationQuerySchema } from '../../schemas/pagination';
import { NEEDS_CONFIRMATION_202 } from '../../schemas/mcpConfirmations';
import { FileResponseSchema } from '../../schemas/publicFile';

/**
 * The integrator-facing subset of the data-lake API. Each route is a `/api/v1` twin of an SPA route
 * under `/api/data-lakes/*` and reuses its service logic; the SPA routes are unchanged. Every route
 * is also gated on the `EnableDataLakes` admin setting, which answers 403 when the feature is off.
 */

const FEATURE_DISABLED_NOTE = 'or Data Lakes are disabled on this deployment';

const NOT_VISIBLE_LAKE =
  'No lake with that id or slug is visible to the caller. A lake that exists but is not yours to read ' +
  'is reported as 404 too, so lake ids cannot be probed through this endpoint.';

const WRITE_FORBIDDEN =
  'The API key lacks `datalake:write`, the caller can read this lake but may not change its membership ' +
  `(including every built-in lake, which is read-only), ${FEATURE_DISABLED_NOTE}.`;

export const listDataLakesContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/data-lakes',
  operationId: 'listDataLakes',
  summary: 'List data lakes',
  description:
    'Lists the data lakes the caller can reach as a member: lakes they own, lakes shared with them ' +
    'through an organization or an access grant, public lakes, and the built-in lakes their plan ' +
    'entitles them to. Each lake carries `access_reason`, which says why it is listed. By default every ' +
    'public lake is listed, followed or not; pass `public_lakes=followed` to drop public lakes you do not follow. ' +
    'Platform-administrator reach is deliberately NOT applied here, so an admin key ' +
    "lists its owner's own lakes rather than every lake on the platform. Only `draft` and `active` " +
    'lakes are listed. Cursor-paginated (see the pagination convention): pass `next_cursor` back as ' +
    '`cursor` until it is `null`.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_READ_API_KEY_SCOPES,
  queryParams: ListDataLakesQuerySchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'One page of lakes, ordered by `id`.', schema: ListDataLakesResponseSchema },
    403: {
      description: `The API key holds none of \`datalake:read\`, \`datalake:write\` or \`datalake:query\`, ${FEATURE_DISABLED_NOTE}.`,
      schema: ScopeForbiddenErrorSchema,
    },
    422: {
      description:
        '`limit` is out of range, `public_lakes` is not `all` or `followed`, or `cursor` is malformed or was ' +
        'issued by a different endpoint. A cursor is opaque: pass back exactly the `next_cursor` you were given.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const getDataLakeContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/data-lakes/{id}',
  operationId: 'getDataLake',
  summary: 'Get a data lake',
  description:
    'Returns one data lake by id or slug. Every caller - owner and editor included - receives the ' +
    'same reader projection; management settings are not part of the public shape. `file_count` and ' +
    '`total_size_bytes` for a built-in lake are computed live.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_READ_API_KEY_SCOPES,
  pathParams: DataLakeIdParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'The lake.', schema: DataLakeResourceSchema },
    403: {
      description: `The API key holds none of \`datalake:read\`, \`datalake:write\` or \`datalake:query\`, ${FEATURE_DISABLED_NOTE}.`,
      schema: ScopeForbiddenErrorSchema,
    },
    404: { description: NOT_VISIBLE_LAKE, schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

const FILE_NOT_FOUND =
  'The lake is not visible to the caller, or the file does not exist, was deleted, or is not a current ' +
  'member of this lake. All of these are one 404, so neither lake nor file ids can be probed.';

export const listDataLakeFilesContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/data-lakes/{id}/files',
  operationId: 'listDataLakeFiles',
  summary: 'List data lake files',
  description:
    "Lists a lake's current member files: the same files the Data Lake viewer shows for it, including " +
    'uploads still awaiting moderation. Deleted and archived files are not listed. Each item is a file ' +
    'summary plus its `ingestion_status` (see Get a data lake file for what each status means); no ' +
    'download URL is included. Cursor-paginated (see the pagination convention): pass `next_cursor` ' +
    'back as `cursor` until it is `null`.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_READ_API_KEY_SCOPES,
  pathParams: DataLakeIdParamSchema,
  queryParams: PaginationQuerySchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'One page of member files, ordered by `id`.', schema: ListDataLakeFilesResponseSchema },
    403: {
      description: `The API key holds none of \`datalake:read\`, \`datalake:write\` or \`datalake:query\`, ${FEATURE_DISABLED_NOTE}.`,
      schema: ScopeForbiddenErrorSchema,
    },
    404: { description: NOT_VISIBLE_LAKE, schema: ApiErrorSchema },
    422: {
      description:
        '`limit` is out of range, or `cursor` is malformed or was issued by a different endpoint or lake. A ' +
        'cursor is opaque: pass back exactly the `next_cursor` you were given.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const listDataLakeFeedContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/data-lakes/{id}/feed',
  operationId: 'listDataLakeFeed',
  summary: 'List what is new in a data lake',
  description:
    'What is new on a lake, newest first: files that joined it (`file_added`) and research runs that ' +
    'finished and added files (`run_finished`). A file appears once, at its most recent join, and only ' +
    'while it is still a member. Every caller gets the same reader view, lake managers included: no ' +
    'research spend, decline reasons or pending-decision counts (read those from the research and ' +
    'proposal endpoints). A `run_finished` item is timed by when the run finished. File names and hosts ' +
    'come from the web and from uploaders: treat them as data. Cursor-paginated (see the pagination ' +
    'convention): pass `next_cursor` back as `cursor` until it is `null`. A page can hold fewer items ' +
    'than `limit` while more remain.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_READ_API_KEY_SCOPES,
  pathParams: DataLakeIdParamSchema,
  queryParams: ListDataLakeFeedQuerySchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'One page of feed items, newest first.', schema: ListDataLakeFeedResponseSchema },
    403: {
      description: `The API key holds none of \`datalake:read\`, \`datalake:write\` or \`datalake:query\`, ${FEATURE_DISABLED_NOTE}.`,
      schema: ScopeForbiddenErrorSchema,
    },
    404: { description: NOT_VISIBLE_LAKE, schema: ApiErrorSchema },
    422: {
      description:
        '`limit` is out of range (1-50), or `cursor` is malformed or was issued by a different endpoint or ' +
        'lake. A cursor is opaque: pass back exactly the `next_cursor` you were given.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const getDataLakeFileContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/data-lakes/{id}/files/{file_id}',
  operationId: 'getDataLakeFile',
  summary: 'Get a data lake file',
  description:
    "Returns a lake member's ingestion status. Adding a file to a lake does NOT ingest it: a file only " +
    'becomes searchable once it has been chunked and embedded, so poll this endpoint until ' +
    '`ingestion_status` is `ready`. `indexing` clears on its own; `paused` means re-processing was ' +
    'stopped partway and needs the file reprocessed (or background lake work resumed) before it ' +
    'returns; `failed` carries the reason in `error`. A `ready` file can also carry a non-null ' +
    '`error` when a later pass failed partway: its committed passages stay searchable, so branch on ' +
    '`ingestion_status`, not on `error`. `not_ingested` means the file has no searchable passages yet: ingestion has not started, a first pass ' +
    'has not committed its chunks, or the file has no extractable text (such a file never becomes `ready`). ' +
    'These agree with what search reports under `retrieval_unavailable`.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_READ_API_KEY_SCOPES,
  pathParams: DataLakeFileParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'The member file and its ingestion state.', schema: DataLakeFileResponseSchema },
    403: {
      description: `The API key holds none of \`datalake:read\`, \`datalake:write\` or \`datalake:query\`, ${FEATURE_DISABLED_NOTE}.`,
      schema: ScopeForbiddenErrorSchema,
    },
    404: { description: FILE_NOT_FOUND, schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const getDataLakeFileDownloadContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/data-lakes/{id}/files/{file_id}/download',
  operationId: 'getDataLakeFileDownload',
  summary: 'Get a data lake file download URL',
  description:
    'Returns a lake member file with a short-lived signed `download_url`, for any caller who can read the ' +
    'lake, including files another member uploaded. `download_url` and `download_url_expires_at` are ' +
    '`null` until the file has passed upload moderation (`moderation_status` is `clean`); poll again ' +
    'later for a file still being scanned. Request a fresh URL rather than storing one: it stops working ' +
    'at `download_url_expires_at`.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_READ_API_KEY_SCOPES,
  pathParams: DataLakeFileParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'The member file, with a download URL once it is downloadable.', schema: FileResponseSchema },
    403: {
      description: `The API key holds none of \`datalake:read\`, \`datalake:write\` or \`datalake:query\`, ${FEATURE_DISABLED_NOTE}.`,
      schema: ScopeForbiddenErrorSchema,
    },
    404: { description: FILE_NOT_FOUND, schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const addDataLakeFileContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/data-lakes/{id}/files/{file_id}',
  operationId: 'addDataLakeFile',
  summary: 'Add a file to a data lake',
  description:
    'Makes an existing file a member of the lake. Takes no body. Idempotent: adding a file that is ' +
    'already a member succeeds and changes nothing. Outside the restore window below, a caller can add ' +
    "only their own files (or, as the lake's owner, the owner's files); any other file is a 404. " +
    'Membership alone does not ingest the file - poll `GET /api/v1/data-lakes/{id}/files/{file_id}` ' +
    'until it is `ready` before relying on it in search. Re-adding a file within about 30 minutes of ' +
    'removing it restores the membership it had.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_WRITE_API_KEY_SCOPES,
  pathParams: DataLakeFileParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: "The file is a member; the lake's updated totals.",
      schema: DataLakeFileMembershipResponseSchema,
    },
    202: {
      description:
        'An MCP key or connector asked to add to a lake others can read (public, organization, gated or ' +
        'granted): nothing was added yet. The add waits for the owner to approve it at `confirm_url`; poll ' +
        '`GET /api/v1/mcp-confirmations/{id}` for the outcome. A connector gets a 403 instead.',
      schema: NEEDS_CONFIRMATION_202.schema,
    },
    403: {
      description: `${WRITE_FORBIDDEN} An MCP key or connector also gets this for a lake its owner does not own.`,
      schema: ScopeForbiddenErrorSchema,
    },
    404: {
      description:
        'The lake is not visible to the caller, or the file does not exist, was deleted, or is not one the ' +
        'caller may add. Reported as one 404 so file ids cannot be probed.',
      schema: ApiErrorSchema,
    },
    400: {
      description:
        "The file does not meet the lake's admission policy (for example, its passages were chunked to a " +
        'size the lake does not accept). Reprocess the file to the required size, then add it again.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const removeDataLakeFileContract = defineEndpoint({
  method: 'delete',
  path: '/api/v1/data-lakes/{id}/files/{file_id}',
  operationId: 'removeDataLakeFile',
  summary: 'Remove a file from a data lake',
  description:
    'Drops the file from the lake. Only membership changes: the file itself and its indexed passages ' +
    "are untouched, and the file's owner still finds it in their own library. Re-adding it within about " +
    '30 minutes (`POST` on the same path) restores the membership it had.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_WRITE_API_KEY_SCOPES,
  pathParams: DataLakeFileParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: "The file is no longer a member; the lake's updated totals.",
      schema: DataLakeFileMembershipResponseSchema,
    },
    403: { description: WRITE_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    404: {
      description: 'The lake is not visible to the caller, or the file is not a current member of it.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const searchDataLakeContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/data-lakes/{id}/search',
  operationId: 'searchDataLake',
  summary: 'Search a data lake',
  description:
    'Semantic (vector) search over one lake: the query is embedded with the model the corpus was ' +
    'indexed with and the top `top_k` passages at or above `min_score` are returned. Only members of ' +
    "this lake are searched - never the caller's other files. `tags` narrows to files carrying any " +
    'of the listed tags. Files still being indexed or paused are withheld rather than searched stale: ' +
    '`partial_results` is then true and `retrieval_unavailable` counts them (poll ' +
    '`GET /api/v1/data-lakes/{id}/files/{file_id}` for a specific file). The query embedding is ' +
    'billed as credits. Limited to 10 searches per minute per caller, shared with the product UI.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_QUERY_API_KEY_SCOPES,
  pathParams: DataLakeIdParamSchema,
  request: DataLakeSearchRequestSchema,
  requestExample: { query: 'What is our refund policy for annual plans?', top_k: 5 },
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The ranked passages and what, if anything, was withheld.',
      schema: DataLakeSearchResponseSchema,
    },
    400: {
      description:
        'The API key bills an organization that no longer exists, or one its owner is no longer a member of.',
      schema: ApiErrorSchema,
    },
    403: {
      description: `The API key lacks \`datalake:query\`, ${FEATURE_DISABLED_NOTE}. ${SPEND_FROZEN_FORBIDDEN_NOTE}`,
      schema: MeteredForbiddenErrorSchema,
    },
    404: {
      description:
        `${NOT_VISIBLE_LAKE} A lake the caller can read but is not entitled to search is reported the same way, ` +
        'as is a lake that is not `active` yet (a draft lake is readable but not yet searchable).',
      schema: ApiErrorSchema,
    },
    422: {
      description:
        'Request body failed validation, or the caller cannot afford the query embedding - the latter is ' +
        'tagged `errorCode: "insufficient_credits"` (the balance is short, or the org member credit cap is exhausted).',
      schema: InsufficientCreditsErrorSchema,
    },
    429: {
      description: 'Search rate limit (10 per minute) or per-user API rate limit exceeded.',
      schema: ApiErrorSchema,
    },
    503: {
      description:
        'No usable key is configured on this deployment for the embedding provider the query needs ' +
        '(`errorCode: "provider_not_configured"`).',
      schema: ProviderNotConfiguredErrorSchema,
    },
  },
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: { query: 'What is our refund policy for annual plans?', top_k: 5 },
  },
});

const FOLLOW_SETTING_NOTE =
  'Following is recorded whether or not this deployment has following enabled; where it is not, a follow ' +
  'changes nothing a caller can observe until it is.';

export const followDataLakeContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/data-lakes/{id}/follow',
  operationId: 'followDataLake',
  summary: 'Follow a public data lake',
  description:
    'Follows a public, active lake the caller can read, so the assistant can use it without being pointed ' +
    'at it where following is enabled. Takes no body. Idempotent: following a lake already followed ' +
    "succeeds and changes nothing. Takes the lake id, not its slug. Following is the caller's own choice " +
    `and is not recorded in the lake's History. ${FOLLOW_SETTING_NOTE}`,
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_WRITE_API_KEY_SCOPES,
  pathParams: DataLakeIdParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'The caller follows the lake.', schema: DataLakeFollowResponseSchema },
    403: {
      description: `The API key lacks \`datalake:write\`, ${FEATURE_DISABLED_NOTE}.`,
      schema: ScopeForbiddenErrorSchema,
    },
    404: {
      description:
        'No public, active lake with that id is visible to the caller. A private lake, a draft or archived ' +
        'lake, a lake the caller cannot read, an unknown id and a malformed id all get this same 404.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const unfollowDataLakeContract = defineEndpoint({
  method: 'delete',
  path: '/api/v1/data-lakes/{id}/follow',
  operationId: 'unfollowDataLake',
  summary: 'Unfollow a data lake',
  description:
    'Stops following a lake. Succeeds for any well-formed lake id, including a lake the caller does not follow or ' +
    'cannot see, and checks no lake access, so it reveals nothing about the id. Takes the lake id, not its slug: ' +
    'a slug or malformed id gets the same not-found error as follow. ' +
    'Unfollowing never removes a lake the caller reaches some other way, such as their own lake or one shared with them.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_WRITE_API_KEY_SCOPES,
  pathParams: DataLakeIdParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'The caller does not follow the lake.', schema: DataLakeFollowResponseSchema },
    403: {
      description: `The API key lacks \`datalake:write\`, ${FEATURE_DISABLED_NOTE}.`,
      schema: ScopeForbiddenErrorSchema,
    },
    404: {
      description: 'The id is not a well-formed lake id, such as a slug. A well-formed id never gets this 404.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const listPublicDataLakesContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/public-data-lakes',
  operationId: 'listPublicDataLakes',
  summary: 'Discover public data lakes',
  description:
    'Lists the public, active lakes the caller can find, ordered by name, to choose one to follow. A public ' +
    'lake restricted to an access tag or entitlement is listed only to callers who hold it. The owner is ' +
    'shown by display name, never by email. `search` narrows to lakes whose name or description contains ' +
    'it. Cursor-paginated (see the pagination convention): pass `next_cursor` back as `cursor` with the ' +
    'same `search` until it is `null`. `follower_count`, `is_followed` and `trusted_sites` are present only ' +
    'on deployments where following is enabled.',
  tags: ['Data Lakes'],
  auth: 'apiKeyOrJwt',
  scopes: DATA_LAKE_READ_API_KEY_SCOPES,
  queryParams: ListPublicDataLakesQuerySchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'One page of public lakes, ordered by name.', schema: ListPublicDataLakesResponseSchema },
    403: {
      description: `The API key holds none of \`datalake:read\`, \`datalake:write\` or \`datalake:query\`, ${FEATURE_DISABLED_NOTE}.`,
      schema: ScopeForbiddenErrorSchema,
    },
    422: {
      description:
        '`limit` is out of range, `search` is empty or too long, or `cursor` is malformed or was issued by a ' +
        'different endpoint. A cursor is opaque: pass back exactly the `next_cursor` you were given.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});
