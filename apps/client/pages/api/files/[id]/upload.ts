import { adminSettingsRepository, FabFile } from '@bike4mind/database';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { MAX_FILE_SIZE_DEFAULT_MB } from '@bike4mind/server-utils/utils/maxFileSizeDefault';
import { getFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { admitLandedUpload } from '@bike4mind/server-utils/s3/uploadSizeGate';
import { recomputeStatsForUploadedFile } from '@bike4mind/server-utils/dataLakes/recomputeStatsForUploadedFile';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { FILES_WRITE_SCOPES } from '@bike4mind/server-utils/files/fileScopes';
import type { Request, Response } from 'express';

/**
 * Self-host file-upload proxy (PUT).
 *
 * In AWS the browser PUTs directly to S3 via a presigned URL. Self-host has no reachable S3:
 * the presign would target the internal MinIO host (unreachable from a browser and blocked by
 * CSP), so createFabFile hands the browser this same-origin route instead. It reads the request
 * body as a size-capped stream, buffers it, then writes it to storage under the FabFile's own key
 * (the storage upload takes a Buffer) and marks the FabFile complete - the PUT completing proves
 * the object landed. The MinIO ObjectCreated webhook still fires to enqueue chunking; marking
 * complete here (not only in the webhook) is what lets the safety-net scan
 * (apps/workers/src/s3/chunkScan.ts) recover a truly-lost webhook, since that scan only rescues
 * status:'complete' files.
 *
 * Auth is normal baseApi (the caller is the logged-in user / API key), so no capability token is
 * needed - but the target FabFile must exist, belong to the caller, and still be awaiting upload.
 * Self-host only (404 otherwise).
 */

/** Coarse Content-Length pre-check ceiling; the exact MaxFileSize cap is enforced mid-stream. */
const BODY_CEILING_BYTES = 512 * 1024 * 1024;

/** S3 and MinIO answer a create-only PUT onto an existing key with 412 PreconditionFailed. */
function isPreconditionFailed(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { name, $metadata } = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return name === 'PreconditionFailed' || $metadata?.httpStatusCode === 412;
}

const uploadRoute = baseApi({ maxBodySize: BODY_CEILING_BYTES, requiredScopes: FILES_WRITE_SCOPES }).put(
  asyncHandler(async (req: Request, res: Response) => {
    if (process.env.B4M_SELF_HOST !== 'true') {
      return res.status(404).json({ error: 'Not found' });
    }

    const fabFileId = String((req.query as { id?: string }).id ?? '');
    const fabFile = await FabFile.findById(fabFileId);
    // Same 404 for missing and not-owned so the route doesn't leak which files exist.
    if (!fabFile || fabFile.userId !== req.user.id) {
      return res.status(404).json({ error: 'File not found' });
    }
    // A server-written row is never a client upload: accepting bytes for one would skip the size gate.
    if (fabFile.status !== 'pending' || !fabFile.clientUpload) {
      return res.status(400).json({ error: 'File is not awaiting upload' });
    }
    if (!fabFile.filePath) {
      return res.status(400).json({ error: 'File has no storage path' });
    }
    const filePath = fabFile.filePath;
    const declaredBytes = fabFile.fileSize ?? 0;

    const maxBytes =
      getSettingsValue(
        'MaxFileSize',
        await getSettingsMap({ adminSettings: adminSettingsRepository }),
        MAX_FILE_SIZE_DEFAULT_MB
      ) *
      1024 *
      1024;

    // Stream with a hard mid-stream cap so a client that lies about (or omits) Content-Length
    // can't exhaust memory: stop and 413 the moment the cap is exceeded.
    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      received += buf.length;
      // Same refusal (and status) as a hosted PUT to the presign, which is bound to the declared size.
      if (received > declaredBytes) {
        req.destroy();
        return res.status(403).json({ error: 'Upload must be exactly the declared size', declaredBytes });
      }
      if (received > maxBytes) {
        req.destroy();
        return res.status(413).json({ error: 'File size exceeds maximum file size', maxBytes });
      }
      chunks.push(buf);
    }
    const body = Buffer.concat(chunks);
    if (body.length !== declaredBytes) {
      return res.status(403).json({ error: 'Upload must be exactly the declared size', declaredBytes });
    }

    // The row goes complete below, which the webhook's size gate skips, so the proxy runs it itself
    // for the MaxFileSize and quota arms.
    if (!(await admitLandedUpload(fabFile, body.length, filePath, req.logger))) {
      return res.status(413).json({ error: 'File is larger than declared or exceeds your storage limit' });
    }

    // Write to the FabFile's own storage key (from the DB, never client-supplied) so the caller
    // can't target an arbitrary key and the webhook fires on the expected object.
    // Create-only, so two concurrent PUTs on a still-pending row cannot both write.
    try {
      await getFilesStorage().upload(body, filePath, {
        ContentType: fabFile.mimeType || (req.headers['content-type'] as string) || 'application/octet-stream',
        ContentLength: body.length,
        IfNoneMatch: '*',
      });
    } catch (err) {
      if (isPreconditionFailed(err)) return res.status(409).json({ error: 'File has already been uploaded' });
      throw err;
    }

    // A successful write proves the object landed, so mark complete here rather than depending on
    // the webhook. A lost webhook then only skips the chunk enqueue, which the safety-net scan
    // recovers; the webhook's own status write (when it arrives) is an idempotent no-op.
    fabFile.status = 'complete';
    await fabFile.save();

    // Same reason the status write does not wait for the webhook: the PUT succeeded, so the file
    // is really in its lakes now. The webhook's own recompute, when it arrives, is idempotent.
    await recomputeStatsForUploadedFile(fabFile, {
      logger: req.logger,
      actor: {
        userId: req.user!.id,
        isAdmin: !!req.user!.isAdmin,
        auditPrincipal: lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo),
      },
    });

    return res.status(200).json({ ok: true, fabFileId: fabFile.id });
  })
);

/**
 * The browser sends `If-None-Match: *` because a hosted presign requires it. Here the write is
 * create-only regardless, and Next answers 304 to ANY response of a request carrying that header,
 * errors included. So drop it first, ahead of baseApi so auth refusals keep their status too.
 */
const handler = (req: Request, res: Response) => {
  delete req.headers['if-none-match'];
  return uploadRoute(req, res);
};

// Raw stream: disable Next's body parser so we can size-cap and forward the bytes ourselves.
export const config = {
  api: {
    bodyParser: false,
    externalResolver: true,
  },
};

export default handler;
