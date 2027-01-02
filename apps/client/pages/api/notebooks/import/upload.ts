import { Permission } from '@bike4mind/common';
import { Session } from '@bike4mind/database/auth';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { ignoreIfNoneMatch } from '@server/middlewares/ignoreIfNoneMatch';
import { S3Storage } from '@bike4mind/fab-pipeline';
import { UploadTooLargeError, spoolRequestToFile } from '@server/utils/spoolRequestToFile';
import { buildNotebookImportKeys, isValidNotebookImportId } from '@bike4mind/server-utils/utils/notebookImportKeys';
import { Resource } from 'sst';
import type { Request, Response } from 'express';

/**
 * Ceiling for a proxied notebook import upload. A notebook export is JSON (sessions, artifacts,
 * tools), not the archive a ChatGPT/Claude history export is, so it does not need the
 * history-import proxy's 1 GB allowance - 100 MB comfortably covers even a large workspace
 * exported as JSON.
 */
export const MAX_NOTEBOOK_IMPORT_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB

const handler = baseApi({ maxBodySize: MAX_NOTEBOOK_IMPORT_UPLOAD_BYTES })
  /**
   * Self-host upload proxy (PUT). MinIO is not browser-reachable and its presign is blocked by
   * the CSP connect-src allow-list, so the browser PUTs here instead and the bytes are written
   * to storage server-side under the same key shape import.ts already computed.
   *
   * Self-host only (404 otherwise).
   */
  .put(
    asyncHandler(async (req: Request, res: Response) => {
      if (process.env.B4M_SELF_HOST !== 'true') {
        return res.status(404).json({ error: 'Not found' });
      }

      const importId = String((req.query as { importId?: string }).importId ?? '');
      if (!isValidNotebookImportId(importId)) {
        return res.status(400).json({ error: 'Invalid importId' });
      }
      const declaredBytes = Number((req.query as { size?: string }).size);
      if (!Number.isInteger(declaredBytes) || declaredBytes <= 0 || declaredBytes > MAX_NOTEBOOK_IMPORT_UPLOAD_BYTES) {
        return res.status(400).json({ error: 'Invalid size' });
      }
      // Same gate the POST applies, re-checked here: this route accepts bytes on its own, so it
      // cannot rely on the presign step having happened.
      if (!req.ability?.can(Permission.create, Session)) {
        return res.status(403).json({ error: 'Cannot create session' });
      }

      let spooled;
      try {
        spooled = await spoolRequestToFile(req, MAX_NOTEBOOK_IMPORT_UPLOAD_BYTES, { filename: 'notebook-import.json' });
      } catch (err) {
        if (err instanceof UploadTooLargeError) {
          // Same teardown as import-history/upload.ts: FIN after the body flushes, never an RST.
          res.on('finish', () => req.socket?.end());
          return res
            .status(413)
            .json({ error: 'Notebook import exceeds the maximum upload size', maxBytes: err.maxBytes });
        }
        throw err;
      }

      try {
        // Same refusal (and status) as a hosted PUT to the presign, which is bound to the declared size.
        if (spooled.bytes !== declaredBytes) {
          return res.status(403).json({ error: 'Upload must be exactly the declared size', declaredBytes });
        }
        const { dataKey } = buildNotebookImportKeys(String(req.user.id), importId);
        await new S3Storage(Resource.historyImportBucket.name).uploadFile(spooled.path, dataKey);
        req.logger?.info(
          `[notebooks/import] proxied upload user=${req.user.id} importId=${importId} bytes=${spooled.bytes}`
        );
        return res.status(200).json({ success: true });
      } finally {
        await spooled.cleanup();
      }
    })
  );

export const config = {
  api: {
    bodyParser: false,
    externalResolver: true,
  },
};

export default ignoreIfNoneMatch(handler);
