import { isImageServeable } from '@bike4mind/common';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableEntityError,
} from '@bike4mind/server-utils/utils/errors';
import { loadAccessibleFabFile, type FabFileAccessRequest } from '@bike4mind/server-utils/files/loadAccessibleFabFile';
import { holdsApiKeyScope, type ScopedRequest } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { FILES_READ_SCOPES } from '@bike4mind/server-utils/files/fileScopes';
import { getFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';

/** A stored file a publish may copy in, checked against the caller's access. Bytes are read only on `read()`. */
export interface PublishFileSource {
  mimeType: string;
  size: number;
  read: () => Promise<Buffer>;
}

/** Called by publishBundle at upload time (size and MIME) and again at finalize (MIME, size, then bytes). */
export type PublishFileSourceResolver = (fileId: string) => Promise<PublishFileSource>;

export const PUBLISH_FILE_SOURCE_ERROR_CODES = {
  scopeRequired: 'file_source_scope_required', // 403
  notFound: 'file_source_not_found', // 404
  notReady: 'file_source_not_ready', // 409
  blocked: 'file_source_blocked', // 422
} as const;

/**
 * Builds the resolver for one request. Access is the same ACL as `GET /api/v1/files/{id}`
 * (`loadAccessibleFabFile`), an API key also needs `files:read`, and the file must have cleared
 * moderation. Bytes come straight from files storage, never from the signed download URL: that
 * URL is withheld until moderation is clean and may point at a private address on self-host.
 */
export function buildPublishFileSourceResolver(req: FabFileAccessRequest & ScopedRequest): PublishFileSourceResolver {
  return async fileId => {
    if (!holdsApiKeyScope(req, FILES_READ_SCOPES)) {
      throw new ForbiddenError('This API key cannot read files; files:read is required to publish a file_id', {
        errorCode: PUBLISH_FILE_SOURCE_ERROR_CODES.scopeRequired,
        required_scopes: FILES_READ_SCOPES,
      });
    }
    const notFound = () =>
      new NotFoundError(`File not found: ${fileId}`, { errorCode: PUBLISH_FILE_SOURCE_ERROR_CODES.notFound });
    if (!isValidObjectId(fileId)) throw notFound();
    const file = await loadAccessibleFabFile(req, fileId).catch((err: unknown) => {
      throw err instanceof NotFoundError ? notFound() : err;
    });
    if (!isImageServeable(file)) {
      if (file.moderationStatus === 'blocked') {
        throw new UnprocessableEntityError(`File ${fileId} was blocked by content moderation`, {
          errorCode: PUBLISH_FILE_SOURCE_ERROR_CODES.blocked,
        });
      }
      throw new ConflictError(`File ${fileId} is still being scanned; try again shortly`, {
        errorCode: PUBLISH_FILE_SOURCE_ERROR_CODES.notReady,
      });
    }
    const { filePath } = file;
    if (!filePath) throw notFound();
    return {
      mimeType: file.mimeType,
      size: file.fileSize,
      read: () => getFilesStorage().download(filePath),
    };
  };
}
