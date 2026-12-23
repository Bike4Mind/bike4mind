import { refuseMcpKeyLakeJoin } from '@server/dataLakes/mcpKeyLakeJoin';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createS3Client } from '@bike4mind/fab-pipeline';
import {
  BatchPresignedUrlRequestInput,
  DATALAKE_TAG_PREFIX,
  DATALAKE_TAG_STRENGTH,
  FabFileSourceType,
  KnowledgeType,
  StorageLimitError,
  type IDataLakeBatchFile,
  type IDataLakeDocument,
  isLakeIngestable,
} from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { consumeFileUploadBudget } from '@server/files/fileUploadBudget';
import { admitPendingUploads } from '@server/files/pendingUploads';
import { createFabFile } from '@bike4mind/server-utils/managers/fabFileManager';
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
import { assertDataLakeTagWriteScope } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import {
  checkStorageLimitForOwner,
  getSettingsMap,
  getSettingsValue,
  resolveSupportedMimeType,
} from '@bike4mind/utils';
import { MAX_FILE_SIZE_DEFAULT_MB } from '@bike4mind/server-utils/utils/maxFileSizeDefault';
import { BadRequestError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import mime from 'mime-types';
import { Request } from 'express';
import { Resource } from 'sst';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeMembershipAuditDb } from '@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb';
import { resolveBrowserUploadUrl } from '@server/utils/browserUploadUrl';
import { FILES_WRITE_SCOPES } from '@bike4mind/server-utils/files/fileScopes';

const s3Client = createS3Client();
const EXPIRES = 600; // 10 minutes

const handler = baseApi({ requiredScopes: FILES_WRITE_SCOPES }).post(async (req: Request, res) => {
  const userId = req.user.id;
  const data = BatchPresignedUrlRequestInput.parse(req.body);
  // A lake, batch or tag can place the new files in a lake, outside the owner-gated add.
  if (data.dataLakeSlug || data.batchId || data.files.some(f => f.tags?.length)) {
    refuseMcpKeyLakeJoin(req.apiKeyInfo);
  }

  // When this upload is bound to a data lake, enforce the same feature gate as the
  // dedicated data-lake endpoints (this is the data-lake upload entry door).
  if (data.dataLakeSlug || data.batchId) {
    const enabled = await adminSettingsRepository.getSettingsValue('EnableDataLakes');
    if (!enabled) {
      return res.status(403).json({ error: 'Feature not available', code: 'FEATURE_DISABLED' });
    }
  }

  // Look up data lake for meta-tag injection. Uploading into a lake is a WRITE, so enforce the
  // creator/admin gate (not just read access) - otherwise a read-only member could inject files.
  // Not-found-style denial when unreadable; manage-denied when readable but not owned.
  const ctx = await toAccessContext(req);
  let dataLake: IDataLakeDocument | undefined;
  if (data.dataLakeSlug) {
    dataLake = await dataLakeService.assertLakeWriteAccess(data.dataLakeSlug, ctx, {
      db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
    });
    if (!isLakeIngestable(dataLake.status)) {
      return res.status(400).json({ error: `Cannot upload into a data lake in '${dataLake.status}' status` });
    }
  }
  const datalakeTag = dataLake?.datalakeTag;

  // The admission contract (#1680) for the lake this upload is JOINING. `assertLakeWriteAccess`
  // above answered "may you write here"; this answers "will this content be findable once it is
  // here". Checked before a single presigned URL is handed out, so a refused upload costs no S3
  // round-trip and no embedding spend. No FabFile exists yet, so the subject is the owner-to-be
  // (the uploader) and the gate predicts from THEIR chunk policy - the same value fabFileChunk
  // will resolve. Report-only unless the lake's EnforceLakeAdmission lever is on.
  const admissionSettings = { adminSettings: adminSettingsRepository, scopedSettings: scopedSettingsRepository };
  if (dataLake) {
    await dataLakeService.assertLakeAdmission([dataLake], [{ userId }], {
      db: admissionSettings,
      logger: req.logger,
    });
  }

  // Defense-in-depth: a caller could also smuggle a `datalake:*` meta-tag for a DIFFERENT lake
  // through per-file tags. Gate every such tag with the same write check. `datalakeTag` itself is
  // resolved server-side from `dataLakeSlug` and never appears in the client payload, so it must
  // be added to the asserted set explicitly - checking `clientMetaTags` alone would let a
  // files:write-only key join a lake via `dataLakeSlug` with no data-lake scope at all.
  const clientMetaTags = data.files.flatMap(f => (f.tags ?? []).map(t => t.name));
  // Covers both membership signals for these new files: a `datalake:*` meta-tag, and a plain
  // content tag matching one of the caller's OWN lakes' `fileTagPrefix` (the prefix arm - see
  // assertDataLakeTagWriteScope's own doc comment). Only the latter needs `userId` - none of
  // these files exist yet, so it can only ever be a JOIN.
  await assertDataLakeTagWriteScope(req, datalakeTag ? [...clientMetaTags, datalakeTag] : clientMetaTags, {
    userId,
    db: { dataLakes: dataLakeRepository },
  });
  const clientTagLakes = await dataLakeService.assertCanWriteDataLakeTags(ctx, clientMetaTags, {
    db: {
      dataLakes: dataLakeRepository,
      dataLakeAccessGrants: dataLakeAccessGrantRepository,
      ...admissionSettings,
    },
    // These files are being created by this request, so the uploader is their owner-to-be.
    members: [{ userId }],
    logger: req.logger,
  });
  // This route creates each FabFile through the manager's direct FabFile.create(), not the
  // fabFileService.createFabFile door that gates the static-registry namespace centrally - so
  // it needs its own check, same as the meta-tag one above.
  dataLakeService.assertCanWriteStaticRegistryTags({ userId, isAdmin: !!req.user.isAdmin }, clientMetaTags);

  // A meta-tag the client sent must name the lake this upload is joining, not merely some lake
  // the caller may write to - which, for an admin, is all of them.
  if (dataLake) {
    try {
      dataLakeService.assertMetaTagsMatchLake(dataLake, clientMetaTags);
    } catch (err) {
      // Worth a log line: a spike here separates a stale client from a real regression, and the
      // refusal message alone cannot tell an operator which lake was asked for. The tags are
      // unconstrained user input, so JSON-encode them - a newline in a tag name would otherwise
      // forge a log line of its own.
      req.logger?.warn(
        `[dataLakes] refused an upload tagged for another lake: resolved=${dataLake.id} tags=${JSON.stringify(clientMetaTags)}`
      );
      throw err;
    }
  }

  // Verify batch ownership before stamping/appending - batchId comes from the body, so without
  // this a caller could inject files into another user's batch (IDOR). Shared with the
  // single-file presign and createFabFile routes so a future caller can't forget this check.
  // It hands back the batch it already read, which the lake-identity check below needs.
  if (data.batchId) {
    const batch = await dataLakeService.assertBatchOwnership(userId, data.batchId, {
      db: { batches: dataLakeBatchRepository },
    });
    try {
      dataLakeService.assertBatchBelongsToLake(batch, dataLake);
    } catch (err) {
      // Logged for the same reason as the meta-tag refusal above: post-deploy, a stale client
      // still sending a name-derived slug and a real regression are indistinguishable from the
      // message alone.
      // Same encoding as the meta-tag line above, for the same reason - these ids are generated
      // rather than user-supplied, but a log line should not depend on that staying true.
      req.logger?.warn(
        `[dataLakes] refused an upload whose batch names another lake: ${JSON.stringify({
          batch: batch.id,
          batchLake: batch.dataLakeId,
          resolved: dataLake?.id ?? null,
        })}`
      );
      throw err;
    }
  }

  // Check individual file sizes against max file size setting
  const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
  const maxFileSize = getSettingsValue('MaxFileSize', settings, MAX_FILE_SIZE_DEFAULT_MB) * 1024 * 1024;

  // Validate every file up front (size + supported type) BEFORE any FabFile is
  // created below, so a single unsupported file can't leave partial lake state.
  // Resolve each type once here and reuse it when stamping the FabFile.
  const resolvedFiles = data.files.map(fileItem => ({
    item: fileItem,
    ...resolveSupportedMimeType(fileItem.fileName, fileItem.mimeType),
  }));

  for (const { item: fileItem, supported } of resolvedFiles) {
    if (!fileItem.fileSize) throw new BadRequestError('No file size provided');
    if (fileItem.fileSize >= maxFileSize) {
      throw new StorageLimitError(`File "${fileItem.fileName}" exceeds maximum file size`, {
        errorCode: 'file_too_large',
        used_bytes: 0,
        limit_bytes: maxFileSize,
        requested_bytes: fileItem.fileSize,
        owner: 'user',
      });
    }
    // Reject unsupported/binary types (e.g. .exe) at the ingest door - the
    // chunker can't vectorize them, so accepting them yields corrupt lake
    // state (a FabFile with 0 chunks).
    if (!supported)
      throw new BadRequestError(
        `File "${fileItem.fileName}" has an unsupported file type${
          fileItem.mimeType ? ` (${fileItem.mimeType})` : ''
        }. Supported types include documents, spreadsheets, images, code, and text files.`
      );
  }

  // Deduped by name: a client may smuggle the same meta-tag the server injects, and there is
  // no reason to persist it twice. The server's copy is spread FIRST and first occurrence
  // wins, so a client-supplied strength on the meta-tag cannot override it.
  //
  // Folded for the meta namespace only, because that is the one namespace whose consumers
  // fold: the write gate and the reconciler both lowercase, so `DataLake:acme` and
  // `datalake:acme` are one tag to them, and persisting both leaves a case-variant ghost that
  // removal (an exact-match pull) would not clear. Content tags stay case-sensitive - the
  // read arms and counters build unflagged regexes, so `Acme:x` and `acme:x` really are two.
  const dedupeKey = (name: string) => (name.toLowerCase().startsWith(DATALAKE_TAG_PREFIX) ? name.toLowerCase() : name);
  const mergeFileTags = (fileItem: (typeof data.files)[number]) =>
    [...(datalakeTag ? [{ name: datalakeTag, strength: DATALAKE_TAG_STRENGTH }] : []), ...(fileItem.tags || [])].filter(
      (tag, i, all) => all.findIndex(other => dedupeKey(other.name) === dedupeKey(tag.name)) === i
    );
  // Same reason as the static-registry check: the prefix-arm join gate in prepareFabFile does not
  // run on this door. Checked per file, before anything is created.
  const prefixArmGate = {
    db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
    candidateLakes: clientMetaTags.some(name => name.includes(':'))
      ? await dataLakeService.loadPrefixArmCandidateLakes([userId], { db: { dataLakes: dataLakeRepository } })
      : [],
  };
  for (const fileItem of data.files) {
    await dataLakeService.gateNewFilePrefixArmJoins(
      ctx,
      userId,
      mergeFileTags(fileItem).map(tag => tag.name),
      prefixArmGate
    );
  }
  // Same owner rule as fabFileService.createFabFile, over the authorized lakes THIS file joins
  // (client tags differ per file). Folded like the dedupe above.
  const ownerOrganizationIdFor = (tags: ReadonlyArray<{ name: string }>) => {
    const fileTagNames = new Set(tags.map(tag => tag.name.toLowerCase()));
    return fabFilesService.pickOwnerOrganizationId(
      [...(dataLake ? [dataLake] : []), ...clientTagLakes].filter(lake =>
        fileTagNames.has(lake.datalakeTag.toLowerCase())
      )
    );
  };

  // Check the batch against each owner's pool before anything is created: files bound for an org
  // lake count against that org, the rest against the caller. Owners are read from the merged
  // tags, before fallback tagging, which only adds content-prefix tags and so cannot move one.
  const bytesByOwnerOrganization = new Map<string | undefined, number>();
  for (const fileItem of data.files) {
    const ownerOrganizationId = ownerOrganizationIdFor(mergeFileTags(fileItem));
    bytesByOwnerOrganization.set(
      ownerOrganizationId,
      (bytesByOwnerOrganization.get(ownerOrganizationId) ?? 0) + (fileItem.fileSize || 0)
    );
  }
  const pending = await admitPendingUploads(req, data.files.length, bytesByOwnerOrganization.keys());
  // Personal usage may have changed since auth while a landed upload was being charged.
  const quotaUser = bytesByOwnerOrganization.has(undefined) ? await userRepository.findById(userId) : req.user;
  if (!quotaUser) throw new UnauthorizedError('Sign in to upload files');
  for (const [organizationId, bytes] of bytesByOwnerOrganization) {
    await checkStorageLimitForOwner(
      { user: quotaUser, organizationId, pendingBytes: pending.bytesFor(organizationId) },
      bytes,
      id => organizationRepository.findById(id)
    );
  }

  // One tagger for the whole request: it memoizes the lake lookup per meta-tag, so a batch of
  // hundreds of files into one lake costs a single read.
  const applyFallbackTags = dataLakeService.createDataLakeFallbackTagger({
    db: { dataLakes: dataLakeRepository },
    logger: req.logger,
  });

  // Resolve the lake BEFORE the per-file loop. The loop below runs under Promise.all, so a
  // rejection there lands after some files have already been created, and those FabFiles are
  // invisible to the client's rollback because it never received their ids. Doing the one
  // lake-dependent read up front means a lookup failure aborts with nothing persisted; the
  // memo makes this free for the files that follow.
  if (datalakeTag) {
    await applyFallbackTags([{ name: datalakeTag, strength: DATALAKE_TAG_STRENGTH }]);
  }

  // Spent after every gate above, so a batch they refuse costs nothing.
  await consumeFileUploadBudget(req, data.files.length);

  const results = await Promise.all(
    resolvedFiles.map(async ({ item: fileItem, mimeType }) => {
      const ext = mime.extension(mimeType);
      const fileKey = `${crypto.randomUUID()}${ext ? `.${ext}` : ''}`;

      // Merge data lake meta-tag with file-specific tags, then guarantee the file also lands
      // under the lake's content prefix. Reconciling AFTER the injection is load-bearing: the
      // meta-tag is resolved server-side from `dataLakeSlug` and never appears in the client
      // payload, so a reconcile over `fileItem.tags` alone would see no lake at all.
      //
      // This is the flat-upload path. The wizard derives content tags from folder structure, so
      // a file picked through "Upload Files..." (relativePath with no separator) contributes
      // none, and append mode has no taxonomy step to supply them either.
      const merged = mergeFileTags(fileItem);
      const tags = await applyFallbackTags(merged);
      const ownerOrganizationId = ownerOrganizationIdFor(tags);

      // Stamp batchId so the existing pipeline (objectCreated -> chunk -> vectorize)
      // correlates the file to its batch and updates batch progress. Without this the
      // batch never receives counter increments and hangs.
      const file = await createFabFile(
        {
          userId,
          filePath: fileKey,
          fileSize: fileItem.fileSize,
          fileName: fileItem.fileName,
          // Store the resolved supported type (not the raw claimed type) so the
          // chunker keys on a type it can vectorize - browsers often report ''
          // or application/octet-stream for supported code/text files.
          mimeType,
          type: KnowledgeType.FILE,
          tags,
          // Admission provenance (#1679): stamp the door so a lake can say which one a member came
          // through. This web upload door is the common case the lake previously could not identify
          // (sourceType left unset); the connector and chat-platform doors already stamp their own.
          sourceType: FabFileSourceType.MANUAL_UPLOAD,
          clientUpload: true,
          ...(ownerOrganizationId && { organizationId: ownerOrganizationId }),
          ...(fileItem.contentHash && { contentHash: fileItem.contentHash }),
          ...(fileItem.relativePath && { relativePath: fileItem.relativePath }),
          ...(data.batchId && { batchId: data.batchId }),
        },
        req.ability!
      );
      await dataLakeService.recordCreatedFileJoins(ctx, [...(dataLake ? [dataLake] : []), ...clientTagLakes], file, {
        db: lakeMembershipAuditDb,
        logger: req.logger,
      });

      // Bound to the declared size the size and storage checks above ran on: S3 refuses any other length.
      // Create-only: the uploader must send `If-None-Match: *` (uploadFileToUrl, the CLI's uploadFileBytes).
      const command = new PutObjectCommand({
        Bucket: Resource.fabFileBucket.name,
        Key: fileKey,
        ContentLength: fileItem.fileSize,
        IfNoneMatch: '*',
      });

      // Hosted returns the direct S3 presign; self-host returns a same-origin proxy URL
      // (S3/MinIO isn't browser-reachable). Shared with the single-file path (createFabFile)
      // so the two upload entry points can't diverge.
      const presignedUrl = await getSignedUrl(s3Client, command, {
        expiresIn: EXPIRES,
        signableHeaders: new Set(['content-length']),
      });
      const url = resolveBrowserUploadUrl(file.id, presignedUrl);

      return {
        fileId: file.id,
        fileKey,
        url,
        fileName: fileItem.fileName,
        manifestEntry: {
          fabFileId: file.id,
          fileName: fileItem.fileName,
          relativePath: fileItem.relativePath,
          contentHash: fileItem.contentHash,
          status: 'pending' as const,
        } satisfies IDataLakeBatchFile,
      };
    })
  );

  // Populate the batch manifest so per-file status updates (claim/updateFileStatus)
  // have entries to target. Atomic $push; safe across the chunked URL requests.
  if (data.batchId) {
    await dataLakeBatchRepository.appendFiles(
      data.batchId,
      results.map(r => r.manifestEntry)
    );
  }

  return res.json({ files: results.map(({ manifestEntry, ...rest }) => rest) });
});

export const config = {
  api: {
    externalResolver: true,
    bodyParser: {
      sizeLimit: '5mb', // Larger body for batch requests
    },
  },
};

export default handler;
