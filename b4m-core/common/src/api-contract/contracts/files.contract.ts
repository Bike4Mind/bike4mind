import { defineEndpoint } from '../defineEndpoint';
import { GENERATED_ASSET_LINEAGE_ROLES } from '../../generatedAsset';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import {
  BulkDeleteFilesRequestSchema,
  BulkDeleteFilesResponseSchema,
  ChunkFileRequestSchema,
  ChunkFileResponseSchema,
  CreateFileUploadRequestSchema,
  CreateFileUploadResponseSchema,
  FileIdParamSchema,
  FileLineageResponseSchema,
  FileResponseSchema,
  FilesByIdsQuerySchema,
  FilesByIdsResponseSchema,
  FileSummarySchema,
  ListFilesQuerySchema,
  ListFilesResponseSchema,
  SearchFilesQuerySchema,
  SearchFilesResponseSchema,
  UpdateFileRequestSchema,
} from '../../schemas/publicFile';
import { ApiErrorSchema, ScopeForbiddenErrorSchema, StorageLimitErrorSchema } from '../../schemas/chat';

/**
 * File upload and read-back for integrators - the input half of any flow that takes a file id
 * (reference images, knowledge files) and the output half of any that returns one.
 *
 * New `/api/v1` routes rather than contracts wrapped around the SPA-internal
 * `/api/files/generate-presigned-url` and `/api/files/{id}`: those return the internal FabFile
 * shape, and LEGACY_PUBLIC_PATHS is frozen. Both doors share their logic with the internal
 * routes (apps/client/server/files/), so the gates cannot drift apart.
 */
// Write does not imply read for files, as on the SPA-internal /api/files doors
// (packages/server-utils/src/files/fileScopes.ts): both doors reach the same file, so they must agree.
const READ_FORBIDDEN = 'The API key lacks `files:read`.';
const WRITE_FORBIDDEN = 'The API key lacks `files:write`.';

export const createFileUploadContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/files',
  operationId: 'createFileUpload',
  summary: 'Start a file upload',
  description:
    'Registers a file and returns a presigned `upload_url`. Uploading is three steps: ' +
    '(1) call this endpoint with the file name, MIME type, and size in bytes; ' +
    '(2) `PUT` the raw bytes to `upload_url` before `upload_url_expires_at` - send no ' +
    '`Authorization` header, the URL signature is the credential, and do send a `Content-Type` ' +
    'matching `mime_type` and `If-None-Match: *`, which makes the upload create-only (the URL ' +
    'signature covers it, so a PUT without it is refused with 403, and a PUT onto an object that ' +
    'already landed is refused with 412); the URL is ' +
    'bound to `file_size`, so the body must be exactly that many ' +
    'bytes or storage refuses it with 403; (3) poll `GET /api/v1/files/{id}` until `moderation_status` is `clean` ' +
    '(usually a few seconds after the PUT), then pass `id` wherever an endpoint ' +
    'takes a file id (for example `fabFileIds` and `referenceImageFabFileIds` on ' +
    '`POST /api/v1/image-edits`). Unsupported types, a size over the ' +
    'upload limit, or a size that would exceed your storage quota are rejected with 400 before any ' +
    'URL is issued. `video/mp4` is accepted only with `purpose: "studio_deliverable"` (a finished ' +
    'video cut, stored and never indexed); without it, it is rejected like any unsupported type. ' +
    'Authenticate with an API key (`b4m_live_`) carrying `files:write`, or a JWT.',
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.WRITE_FILES],
  request: CreateFileUploadRequestSchema,
  emitsRateLimitHeaders: true,
  requestExample: { file_name: 'reference.png', mime_type: 'image/png', file_size: 482133 },
  responses: {
    201: {
      description: 'The file is registered; PUT its bytes to `upload_url`.',
      schema: CreateFileUploadResponseSchema,
      example: {
        id: '<fileId>',
        upload_url: 'https://<bucket>.s3.amazonaws.com/<key>?X-Amz-Signature=...',
        upload_url_expires_at: '2026-09-29T12:10:00.000Z',
      },
    },
    400: {
      description:
        'Unsupported file type, file larger than the upload limit, or storage quota exceeded. A size or quota ' +
        'refusal carries a stable `errorCode` plus `used_bytes`, `limit_bytes`, `requested_bytes` and `owner`, ' +
        'always together; an unsupported type carries none of them. This endpoint checks only the user quota and ' +
        'the per-file cap, so `org_storage_limit_exceeded` is never returned here.',
      schema: StorageLimitErrorSchema,
    },
    429: {
      description:
        'Per-user rate limit exceeded, the hourly file allowance shared with uploads is spent, or too many ' +
        'uploads are already in progress. The in-progress case carries `code: pending_upload_limit` and a ' +
        '`Retry-After` header when waiting for them to finish will help; it has no `Retry-After` when uploads are ' +
        'blocked for the account or the request alone exceeds the cap.',
      schema: ApiErrorSchema,
    },
  },
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: { file_name: 'reference.png', mime_type: 'image/png', file_size: 482133 },
  },
});

export const getFileContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/files/{id}',
  operationId: 'getFile',
  summary: 'Get a file',
  description:
    'Returns a file you own or that has been shared with you, with a short-lived signed ' +
    '`download_url` once it is downloadable. This is both the upload poll (after ' +
    '`POST /api/v1/files`) and the way to fetch any file id another endpoint hands back. ' +
    '`download_url` is `null` until `moderation_status` is `clean`; ' +
    'it expires at `download_url_expires_at`, so re-read this endpoint rather than storing it. ' +
    'Safe (GET) requests are exempt from the per-day API-key quota: a poll consumes no daily ' +
    'slot, and only the per-minute burst limit applies. Authenticate with an API key (`b4m_live_`) ' +
    'carrying `files:read`, or a JWT.',
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.READ_FILES],
  pathParams: FileIdParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The file, and a download URL if it is downloadable.',
      schema: FileResponseSchema,
      example: {
        id: '<fileId>',
        file_name: 'reference.png',
        mime_type: 'image/png',
        file_size: 482133,
        moderation_status: 'clean',
        download_url: 'https://<cdn>/<key>?Signature=...',
        download_url_expires_at: '2026-09-30T12:00:00.000Z',
        created_at: '2026-09-29T12:00:00.000Z',
      },
    },
    403: { description: READ_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    404: { description: 'No file with that id is visible to the caller.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: {},
  },
});

export const listFilesContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/files',
  operationId: 'listFiles',
  summary: 'List files',
  description:
    'Lists the files you own, newest first, excluding archived and deleted ones. Files shared with you are not ' +
    'listed, though `GET /api/v1/files/{id}` resolves them by id: listing shares would need access ' +
    'checks that cannot be paged by cursor. Items carry no `download_url`; fetch a file by id for its ' +
    'bytes. `search` keeps only files whose name contains it, ignoring case; results stay newest ' +
    'first with no relevance ranking. Cursor-paginated (see the pagination convention): pass ' +
    '`next_cursor` back as `cursor`, with the same `search`, until it is `null`. Safe (GET) requests ' +
    'are exempt from the per-day API-key quota; only the per-minute burst limit applies. ' +
    'Authenticate with an API key (`b4m_live_`) carrying `files:read`, or a JWT.',
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.READ_FILES],
  queryParams: ListFilesQuerySchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'One page of files, newest first by `id`.',
      schema: ListFilesResponseSchema,
      example: {
        data: [
          {
            id: '<fileId>',
            file_name: 'reference.png',
            mime_type: 'image/png',
            file_size: 482133,
            moderation_status: 'clean',
            created_at: '2026-09-29T12:00:00.000Z',
          },
        ],
        next_cursor: null,
      },
    },
    403: { description: READ_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    422: {
      description:
        '`limit` or `search` is out of range, or `cursor` is malformed or was issued by a different ' +
        'endpoint. A cursor is opaque: pass back exactly the `next_cursor` you were given.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

const UPDATE_EXAMPLE = { file_name: 'q3-notes.pdf' };

export const updateFileContract = defineEndpoint({
  method: 'patch',
  path: '/api/v1/files/{id}',
  operationId: 'updateFile',
  summary: 'Update a file',
  description:
    'Renames a file you can edit or changes its notes: a file you own, or one shared with you with ' +
    'edit (`update`) permission. Omitted fields are left unchanged. Unknown body fields are rejected. ' +
    'The response is the file summary, with no `download_url`: fetch the bytes from ' +
    '`GET /api/v1/files/{id}`, which requires `files:read`.',
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.WRITE_FILES],
  pathParams: FileIdParamSchema,
  request: UpdateFileRequestSchema,
  requestExample: UPDATE_EXAMPLE,
  emitsRateLimitHeaders: true,
  responses: {
    200: { description: 'The updated file summary.', schema: FileSummarySchema },
    403: { description: WRITE_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    404: {
      description:
        'No file with that id is yours to edit. A file you cannot edit, one that does not exist and a ' +
        'malformed id are all reported as 404, so file ids cannot be probed through this endpoint.',
      schema: ApiErrorSchema,
    },
    422: { description: 'Request body failed validation.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: UPDATE_EXAMPLE },
});

export const deleteFileContract = defineEndpoint({
  method: 'delete',
  path: '/api/v1/files/{id}',
  operationId: 'deleteFile',
  summary: 'Delete a file',
  description:
    'Deletes a file you own and frees its storage. On a file shared with you it removes only your ' +
    "access (an unshare): the owner's file is kept.",
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.WRITE_FILES],
  pathParams: FileIdParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    204: { description: 'The file was deleted, or your access to it was removed.', noBody: true },
    403: { description: WRITE_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    404: {
      description:
        'No file with that id is yours or shared with you directly (a file you reach only through a ' +
        'group or a data lake cannot be deleted here). A file that does not exist and a malformed id ' +
        'are both reported as 404.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false },
});

const CHUNK_EXAMPLE = { chunk_size: 512 };

export const chunkFileContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/files/{id}/chunk',
  operationId: 'chunkFile',
  summary: 'Re-chunk a file',
  description:
    'Queues the chunking and embedding pipeline for a file you can edit: a file you own, or one shared ' +
    'with you with edit (`update`) permission. `chunk_size` is the passage target in tokens, an integer ' +
    'between 64 and 1500 inclusive; a value outside that range is rejected rather than adjusted. ' +
    'Work is asynchronous and there is nothing to poll: a `200` only acknowledges that the job is queued, ' +
    'and its passages appear on the file once it finishes. A file that is already being ' +
    'chunked is refused with 409. Authenticate with an API key (`b4m_live_`) carrying `files:write`, or a JWT.',
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.WRITE_FILES],
  pathParams: FileIdParamSchema,
  request: ChunkFileRequestSchema,
  requestExample: CHUNK_EXAMPLE,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The chunking job is queued.',
      schema: ChunkFileResponseSchema,
      example: { message_id: '<messageId>' },
    },
    403: { description: WRITE_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    404: {
      description:
        'No file with that id is yours to edit. A file you cannot edit, one that does not exist and a ' +
        'malformed id are all reported as 404.',
      schema: ApiErrorSchema,
    },
    409: { description: 'The file is already being chunked.', schema: ApiErrorSchema },
    422: {
      description: 'Request body failed validation, including a `chunk_size` out of range.',
      schema: ApiErrorSchema,
    },
    429: {
      description:
        'Per-user rate limit exceeded, or the hourly file allowance shared with uploads is spent: a re-chunk costs one file.',
      schema: ApiErrorSchema,
    },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: CHUNK_EXAMPLE },
});

export const searchFilesContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/files/search',
  operationId: 'searchFiles',
  summary: 'Search files',
  description:
    'Searches the files you own, plus files shared with you and, for a key that also holds `datalake:read`, ' +
    'data-lake files you can read. `q` keeps only files whose name contains it, ignoring case; omit it to list by name. `type` ' +
    'narrows to one kind of file. Returns the first `limit` matches (default 25, maximum 100) and is not ' +
    'paginated, so narrow with `q` and `type` rather than paging; use `GET /api/v1/files` to walk every ' +
    'file you own. Each file carries a `download_url` once it is downloadable. Safe (GET) requests are exempt ' +
    'from the per-day API-key quota; only the per-minute burst limit applies. Authenticate with an API key ' +
    '(`b4m_live_`) carrying `files:read`, or a JWT.',
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.READ_FILES],
  queryParams: SearchFilesQuerySchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The best matches, up to `limit`.',
      schema: SearchFilesResponseSchema,
      example: {
        files: [
          {
            id: '<fileId>',
            file_name: 'q3-notes.pdf',
            mime_type: 'application/pdf',
            file_size: 482133,
            moderation_status: 'clean',
            download_url: 'https://<cdn>/<key>?Signature=...',
            download_url_expires_at: '2026-09-30T12:00:00.000Z',
            created_at: '2026-09-29T12:00:00.000Z',
          },
        ],
      },
    },
    403: { description: READ_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    422: { description: '`q`, `type` or `limit` is out of range.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

export const getFilesByIdsContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/files/by-ids',
  operationId: 'getFilesByIds',
  summary: 'Get several files by id',
  description:
    'Returns the files with the given ids, each with a `download_url` once it is downloadable. `ids` is ' +
    'a comma-separated list of at most 100 file ids. An id that does not exist, is malformed, or is not ' +
    'visible to you is left out of `files` rather than failing the request, so compare the ids you got ' +
    'back against the ones you sent. Data-lake files are returned only to a key that also holds ' +
    '`datalake:read`. Safe (GET) requests are exempt from the per-day API-key quota; only the per-minute ' +
    'burst limit applies. Authenticate with an API key (`b4m_live_`) carrying `files:read`, or a JWT.',
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.READ_FILES],
  queryParams: FilesByIdsQuerySchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The visible files among the requested ids.',
      schema: FilesByIdsResponseSchema,
      example: {
        files: [
          {
            id: '<fileId>',
            file_name: 'reference.png',
            mime_type: 'image/png',
            file_size: 482133,
            moderation_status: 'clean',
            download_url: 'https://<cdn>/<key>?Signature=...',
            download_url_expires_at: '2026-09-30T12:00:00.000Z',
            created_at: '2026-09-29T12:00:00.000Z',
          },
        ],
      },
    },
    403: { description: READ_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    422: { description: '`ids` is empty, or lists more than 100 ids.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: {} },
});

const BULK_DELETE_EXAMPLE = { file_ids: ['<fileId>', '<otherFileId>'] };

export const bulkDeleteFilesContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/files/bulk-delete',
  operationId: 'bulkDeleteFiles',
  summary: 'Delete several files',
  description:
    'Deletes up to 100 files in one call, as `DELETE /api/v1/files/{id}` would for each: a file you own ' +
    'is deleted and its storage freed; on a file shared with you only your access is removed. The ' +
    'request is not atomic. Every requested id lands in exactly one of `deleted`, `unshared`, ' +
    '`not_found` or `failed`, so a partial failure still answers `200`: retry the ids in `failed`. ' +
    'Authenticate with an API key (`b4m_live_`) carrying `files:write`, or a JWT.',
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.WRITE_FILES],
  request: BulkDeleteFilesRequestSchema,
  requestExample: BULK_DELETE_EXAMPLE,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The outcome for each requested id.',
      schema: BulkDeleteFilesResponseSchema,
      example: { deleted: ['<fileId>'], unshared: [], not_found: ['<otherFileId>'], failed: [] },
    },
    403: { description: WRITE_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    422: { description: '`file_ids` is empty, or lists more than 100 ids.', schema: ApiErrorSchema },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: BULK_DELETE_EXAMPLE },
});

export const getFileLineageContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/files/{id}/lineage',
  operationId: 'getFileLineage',
  summary: 'Get what a generated file was made from and into',
  description:
    'Returns the trail around a file: `ancestors` (the file itself first, then what it was made from, ' +
    'walked up to 8 generations and 32 files) and `children` (up to 24 readable files made directly from it, ' +
    'newest first), with one `edges` entry per link naming the `role` the parent played (' +
    GENERATED_ASSET_LINEAGE_ROLES.map(role => `\`${role}\``).join(', ') +
    '). An ancestor you ' +
    'cannot read is returned `redacted` with only its id and depth, and its own inputs are not followed. ' +
    '`request` on a node is the stored generation request, for re-running it with different settings. ' +
    'Safe (GET) requests are exempt from the per-day API-key quota; only the per-minute burst limit applies. ' +
    'Authenticate with an API key (`b4m_live_`) carrying `files:read`, or a JWT.',
  tags: ['Files'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.READ_FILES],
  pathParams: FileIdParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The trail around the file.',
      schema: FileLineageResponseSchema,
      example: {
        file_id: '<fileId>',
        ancestors: [
          {
            file_id: '<fileId>',
            depth: 0,
            redacted: false,
            file_name: 'fox-animated.mp4',
            mime_type: 'video/mp4',
            generator: 'video',
            model_id: 'veo-3',
            prompt: 'The fox trots through snow',
            download_url: 'https://<cdn>/<key>?Signature=...',
            created_at: '2026-09-29T12:00:00.000Z',
            request: { aspectRatio: '16:9' },
          },
          {
            file_id: '<parentFileId>',
            depth: 1,
            redacted: true,
            file_name: null,
            mime_type: null,
            generator: null,
            model_id: null,
            prompt: null,
            download_url: null,
            created_at: null,
            request: null,
          },
        ],
        children: [],
        edges: [{ parent_id: '<parentFileId>', child_id: '<fileId>', role: 'first_frame' }],
        truncated: false,
      },
    },
    403: { description: READ_FORBIDDEN, schema: ScopeForbiddenErrorSchema },
    404: {
      description:
        'No file with that id is visible to you. A file that does not exist, one you cannot read and a ' +
        'malformed id are all reported as 404.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false },
});
