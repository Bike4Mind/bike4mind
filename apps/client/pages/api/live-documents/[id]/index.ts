import { z } from 'zod';
import { liveDocumentRenameSchema } from '@bike4mind/common';
import { deleteLiveDocument, renameLiveDocument } from '@bike4mind/server-utils/liveDocuments/changes';
import { readLiveDocument } from '@bike4mind/server-utils/liveDocuments/queries';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

const idSchema = z.string();

/** GET reads a document, PATCH renames it, DELETE can be restored. */
const handler = baseApi({ auth: 'jwtOnly' })
  .get(
    rateLimit({ limit: 120, windowMs: 60_000, bucket: 'live-document-read' }),
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(await readLiveDocument(req.user, idSchema.parse(req.query.id)));
    })
  )
  .patch(
    csrfProtection(),
    rateLimit({ limit: 60, windowMs: 60_000, bucket: 'live-document-rename' }),
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const { title } = liveDocumentRenameSchema.parse(req.body);
      await renameLiveDocument(req.user, idSchema.parse(req.query.id), title);
      res.status(204).end();
    })
  )
  .delete(
    csrfProtection(),
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      await deleteLiveDocument(req.user, idSchema.parse(req.query.id));
      res.status(204).end();
    })
  );

export const config = { api: { externalResolver: true } };

export default handler;
