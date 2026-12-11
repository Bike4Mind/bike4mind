import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createS3Client } from '@bike4mind/fab-pipeline';
import {
  FabFileSourceType,
  FileEvents,
  FileGeneratePresignedUrlRequestInputType,
  KnowledgeType,
  StorageLimitError,
} from '@bike4mind/common';
import {
  adminSettingsRepository,
  dataLakeBatchRepository,
  dataLakeRepository,
  dataLakeAccessGrantRepository,
  scopedSettingsRepository,
  organizationRepository,
  userRepository,
} from '@bike4mind/database';
import { dataLakeService, fabFilesService } from '@bike4mind/services';
import {
  checkStorageLimitForOwner,
  getSettingsMap,
  getSettingsValue,
  isMp4Upload,
  resolveSupportedMimeType,
} from '@bike4mind/utils';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeMembershipAuditDb } from '@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb';
import { assertDataLakeTagWriteScope } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { createFabFile } from '@bike4mind/server-utils/managers/fabFileManager';
import { consumeFileUploadBudget } from '@server/files/fileUploadBudget';
import { admitPendingUploads } from '@server/files/pendingUploads';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import { MAX_FILE_SIZE_DEFAULT_MB } from '@bike4mind/server-utils/utils/maxFileSizeDefault';
import type { Request } from 'express';
import mime from 'mime-types';
import { Resource } from 'sst';

const s3Client = createS3Client();

/** Seconds. */
export const PRESIGNED_UPLOAD_EXPIRES_IN = 600;
// A bare generate upload is one small PNG PUT straight away; a short window limits how long the URL can be replayed after the scan.
export const BARE_PRESIGNED_UPLOAD_EXPIRES_IN = 60;

export type PresignedUpload = {
  url: string;
  fileId: string;
  fileKey: string;
};

/**
 * Admits a single-file upload - every size, quota, type, and data-lake gate - then creates the
 * `pending` FabFile and presigns the PUT for its bytes. The S3 ObjectCreated handler
 * (apps/workers/src/s3/objectCreated.ts) flips it to `complete` once the bytes land.
 *
 * Shared by the SPA-internal `POST /api/files/generate-presigned-url` and the public
 * `POST /api/v1/files`, so the two doors cannot admit different uploads. The PUT is not
 * ContentType-bound, deliberately - see the note in pages/api/files/createFabFile.ts.
 */
export async function createPresignedUpload<Params, ResBody, ReqBody, Query>(
  req: Request<Params, ResBody, ReqBody, Query>,
  data: FileGeneratePresignedUrlRequestInputType,
  provenance?: { sourceMetadata: Record<string, unknown>; contentType: string }
): Promise<PresignedUpload> {
  const userId = req.user.id;

  // Same effective gate as the batch-presign sibling (generate-presigned-urls-batch.ts):
  // when this upload is bound to a data lake batch, the feature must actually be on. Same
  // 403 + FEATURE_DISABLED code, but a different response shape - this route throws
  // ForbiddenError (rendered by errorHandler as {code, name, error, request_id}), while the
  // sibling still hand-rolls res.status(403).json({error, code}). Convert the sibling to
  // throw too if exact parity is ever wanted.
  if (data.batchId) {
    const enabled = await adminSettingsRepository.getSettingsValue('EnableDataLakes');
    if (!enabled) throw new ForbiddenError('Feature not available', { code: 'FEATURE_DISABLED' });
  }

  const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
  const maxFileSize = getSettingsValue('MaxFileSize', settings, MAX_FILE_SIZE_DEFAULT_MB) * 1024 * 1024;

  if (!data.fileSize) throw new BadRequestError('No file size provided');
  if (data.fileSize < 0) throw new BadRequestError('File size must be positive');
  if (data.fileSize >= maxFileSize) {
    throw new StorageLimitError('File size exceeds maximum file size', {
      errorCode: 'file_too_large',
      used_bytes: 0,
      limit_bytes: maxFileSize,
      requested_bytes: data.fileSize,
      owner: 'user',
    });
  }

  // Applying a lake's `datalake:*` meta-tag is a WRITE into that lake - gate it so this
  // presign door can't be used to inject files into a lake the caller only reads. Full actor
  // (ctx) + the grant repo so a transferred owner / curator / org admin can upload here too,
  // matching the batch presign door (generate-presigned-urls-batch.ts).
  const requestedTagNames = (data.tags ?? []).map(t => t.name);
  // Covers both membership signals for this new file: a `datalake:*` meta-tag, and a plain
  // content tag matching one of the caller's OWN lakes' `fileTagPrefix` (the prefix arm - see
  // assertDataLakeTagWriteScope's own doc comment). Only the latter needs `userId` - this
  // file does not exist yet, so it can only ever be a JOIN.
  await assertDataLakeTagWriteScope(req, requestedTagNames, { userId, db: { dataLakes: dataLakeRepository } });
  const ctx = await toAccessContext(req);
  const targetLakes = await dataLakeService.assertCanWriteDataLakeTags(ctx, requestedTagNames, {
    db: {
      dataLakes: dataLakeRepository,
      dataLakeAccessGrants: dataLakeAccessGrantRepository,
      adminSettings: adminSettingsRepository,
      scopedSettings: scopedSettingsRepository,
    },
    // This request creates the file, so the caller is its owner-to-be and the admission
    // contract (#1680) predicts against their chunk policy.
    members: [{ userId }],
    logger: req.logger,
  });
  // This route creates the FabFile through the manager's direct FabFile.create(), not the
  // fabFileService.createFabFile door that gates the static-registry namespace centrally -
  // so it needs its own check, same as the meta-tag one above.
  dataLakeService.assertCanWriteStaticRegistryTags({ userId, isAdmin: !!req.user.isAdmin }, requestedTagNames);
  // Same reason: the prefix-arm join gate in prepareFabFile does not run on this door.
  await dataLakeService.gateNewFilePrefixArmJoins(ctx, userId, requestedTagNames, {
    db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
  });

  // Same owner rule as fabFileService.createFabFile, which this direct create bypasses. Resolved
  // before the quota gate so the bytes are checked against the pool they will be billed to.
  const ownerOrganizationId = fabFilesService.pickOwnerOrganizationId(targetLakes);
  const pending = await admitPendingUploads(req, 1, [ownerOrganizationId]);
  // Read the counter after the reservation snapshot so a charge committed since auth is not missed.
  const quotaUser = ownerOrganizationId ? req.user : await userRepository.findById(userId);
  if (!quotaUser) throw new UnauthorizedError('Sign in to upload files');
  await checkStorageLimitForOwner(
    { user: quotaUser, organizationId: ownerOrganizationId, pendingBytes: pending.bytesFor(ownerOrganizationId) },
    data.fileSize,
    id => organizationRepository.findById(id)
  );

  // A file joining a lake must also land under that lake's content prefix, or it is
  // invisible to tag-counts and to the Explorer's tag tree.
  const tags = await dataLakeService.reconcileDataLakeFallbackTags(data.tags ?? [], {
    db: { dataLakes: dataLakeRepository },
    logger: req.logger,
  });

  // Verify batch ownership before stamping - batchId comes from the body (IDOR otherwise).
  // Shared with the batch-presign and createFabFile routes (see assertBatchOwnership).
  if (data.batchId) {
    await dataLakeService.assertBatchOwnership(userId, data.batchId, { db: { batches: dataLakeBatchRepository } });
  }

  // Reject unsupported/binary types (e.g. .exe) - the chunker can't
  // vectorize them, and the prior `mime.extension()` guard let generic
  // binaries (application/octet-stream mapped to "bin") slip through.
  // A Studio deliverable (purpose opted in by the caller) may be an MP4 render. It is media-only:
  // the object-created handler skips chunking for video/* (isMediaOnlyMimeType), so it is stored
  // and never indexed. Without the purpose, and on the batch door and the global allowlist, mp4 is
  // refused as before. A still deliverable (png, jpeg) needs no exception: images are on the allowlist.
  const studioDeliverable = data.purpose === 'studio_deliverable';
  const { mimeType, supported } =
    studioDeliverable && isMp4Upload(data.fileName, data.mimeType)
      ? { mimeType: 'video/mp4', supported: true }
      : resolveSupportedMimeType(data.fileName, data.mimeType);
  if (!supported)
    throw new BadRequestError(
      `File "${data.fileName}" has an unsupported file type${
        data.mimeType ? ` (${data.mimeType})` : ''
      }. Supported types include documents, spreadsheets, images, code, and text files.`
    );

  const ext = mime.extension(mimeType);
  const fileKey = `${crypto.randomUUID()}${ext ? `.${ext}` : ''}`;

  // Bound to the declared size the size and storage checks above ran on: S3 refuses any other length.
  // Create-only: the PUT fails if the key exists, so the uploader must send `If-None-Match: *`.
  const command = new PutObjectCommand({
    Bucket: Resource.fabFileBucket.name,
    Key: fileKey,
    ContentLength: data.fileSize,
    IfNoneMatch: '*',
    // The narrow ai:generate upload also binds its validated type.
    ...(provenance && { ContentType: provenance.contentType }),
  });

  // Spent after every admission gate above, so a refused upload costs nothing.
  await consumeFileUploadBudget(req, 1);

  // Create File metadata, status will be set to `pending` by default
  const file = await createFabFile(
    {
      userId,
      filePath: fileKey,
      fileSize: data.fileSize,
      fileName: data.fileName,
      mimeType: mimeType,
      type: KnowledgeType.FILE,
      // Admission provenance (#1679): stamp the door - the web upload path the lake previously
      // could not identify. Mirrors the batch door and the connector/chat-platform doors.
      sourceType: FabFileSourceType.MANUAL_UPLOAD,
      clientUpload: true,
      ...(req.apiKeyInfo?.keyId && { apiKeyId: req.apiKeyInfo.keyId }),
      ...(ownerOrganizationId && { organizationId: ownerOrganizationId }),
      ...(provenance && { sourceMetadata: provenance.sourceMetadata }),
      ...(data.contentHash && { contentHash: data.contentHash }),
      ...(data.batchId && { batchId: data.batchId }),
      ...(data.relativePath && { relativePath: data.relativePath }),
      // Keyed on the reconciled list, not `data.tags`: reconciling can add a tag the client
      // never sent, and gating the spread on the request's own array would drop it.
      ...(tags.length > 0 && { tags }),
    },
    req.ability!
  );
  await dataLakeService.recordCreatedFileJoins(ctx, targetLakes, file, {
    db: lakeMembershipAuditDb,
    logger: req.logger,
  });

  const expiresIn = provenance ? BARE_PRESIGNED_UPLOAD_EXPIRES_IN : PRESIGNED_UPLOAD_EXPIRES_IN;
  // The presigner leaves these headers unsigned by default, so they must be opted in for the bound
  // length (and type) above to hold.
  const url = await getSignedUrl(s3Client, command, {
    expiresIn,
    signableHeaders: new Set(provenance ? ['content-length', 'content-type'] : ['content-length']),
  });

  await logEvent(
    {
      userId,
      type: FileEvents.GENERATE_FILE_PRESIGNED_URL,
      metadata: { id: file.id, url, expiry: expiresIn },
    },
    { ability: req.ability }
  );

  return { url, fileId: file.id, fileKey };
}
