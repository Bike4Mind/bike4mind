/**
 * GET  /api/v1/files - list the caller's own files, newest first and cursor-paginated, with an
 *                      optional name search.
 * POST /api/v1/files - start a file upload: register a `pending` file and presign the PUT for its
 * bytes. Admission is shared with the SPA-internal generate-presigned-url route via
 * `createPresignedUpload`; these handlers only map the published snake_case shape.
 */

import { createFileUploadContract, listFilesContract } from '@bike4mind/common';
import { dataLakeRepository, fabFileRepository } from '@bike4mind/database';
import {
  findPrefixArmChanges,
  loadPrefixArmCandidateLakes,
} from '@bike4mind/services/dataLakeService/prefixArmMembership';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { decodeCursor, encodeCursor } from '@server/utils/cursorPagination';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { UnprocessableEntityError } from '@bike4mind/server-utils/utils/errors';
import { createPresignedUpload, PRESIGNED_UPLOAD_EXPIRES_IN } from '@server/files/createPresignedUpload';
import { toPublicFileSummary } from '@server/files/toPublicFile';
import type { Logger } from '@bike4mind/observability';

const CURSOR_SCOPE = 'v1.files';
const MCP_SOURCE_TAG = 'source:mcp';

/**
 * The tag an MCP key's or connector's upload carries so its owner can find what agents added, or none when it would
 * join one of the owner's lakes through a `source:` fileTagPrefix: a lake add from an MCP key goes through
 * POST /api/v1/data-lakes/{id}/files/{file_id} and its owner gate, never through a tag.
 */
async function mcpSourceTags(userId: string, logger: Logger) {
  const db = { dataLakes: dataLakeRepository };
  try {
    const candidateLakes = await loadPrefixArmCandidateLakes([userId], { db });
    if (candidateLakes.length > 0) {
      const { joins } = await findPrefixArmChanges(
        { fileOwnerUserId: userId, currentTagNames: [], resultingTagNames: [MCP_SOURCE_TAG] },
        { db, candidateLakes }
      );
      if (joins.length > 0) return [];
    }
  } catch (error) {
    // The tag is optional; without the lake check it could join a lake, so drop it rather than fail the upload.
    logger.warn('Skipping the source:mcp tag: the lake check failed', { error });
    return [];
  }
  return [{ name: MCP_SOURCE_TAG, strength: 1 }];
}

const listRoute = nextRouteForContract(listFilesContract, {
  // Like GET /api/v1/files/{id} and every sibling v1 list: a page costs no daily slot. Only safe
  // methods are exempted, and the per-minute burst limit still applies.
  exemptReadsFromDailyRateLimit: true,
  rateLimit: perUserRateLimit('GET /api/v1/files'),
}).get(async (req, res) => {
  const { limit, cursor, search } = req.validatedQuery;
  const beforeId = cursor === undefined ? undefined : decodeCursor(cursor, CURSOR_SCOPE);
  // A cursor carries the last id this endpoint served, so anything else was not minted here.
  if (beforeId !== undefined && !isValidObjectId(beforeId)) {
    throw new UnprocessableEntityError('Invalid cursor');
  }

  const page = await fabFileRepository.listOwnedBeforeId(req.user.id, { beforeId, limit, search });
  const lastId = page.data.at(-1)?.id;

  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({
    data: page.data.map(toPublicFileSummary),
    next_cursor: page.hasMore && lastId ? encodeCursor(CURSOR_SCOPE, String(lastId)) : null,
  });
});

const createRoute = nextRouteForContract(createFileUploadContract, {
  rateLimit: perUserRateLimit('POST /api/v1/files'),
}).post(async (req, res) => {
  const { file_name, mime_type, file_size } = req.validated;
  const tags = req.apiKeyInfo?.exposureCeiling ? await mcpSourceTags(String(req.user.id), req.logger) : [];
  const { url, fileId } = await createPresignedUpload(req, {
    fileName: file_name,
    mimeType: mime_type,
    fileSize: file_size,
    ...(tags.length > 0 && { tags }),
  });

  return res.status(201).json({
    id: fileId,
    upload_url: url,
    upload_url_expires_at: new Date(Date.now() + PRESIGNED_UPLOAD_EXPIRES_IN * 1000).toISOString(),
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default dispatchByMethod({ GET: listRoute, POST: createRoute });
