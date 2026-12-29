import { z } from 'zod';
import { liveDocumentCreateSchema } from '@bike4mind/common';
import { createLiveDocument } from '@bike4mind/server-utils/liveDocuments/changes';
import { listLiveDocuments } from '@bike4mind/server-utils/liveDocuments/queries';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  deleted: z.enum(['true', 'false']).default('false'),
});

/**
 * GET lists the documents the caller can open. POST creates one in an organization they belong to. A normal
 * sign-in only, like every route here: no API key, OAuth token or impersonated session.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .get(
    asyncHandler(async (req, res) => {
      const { page, deleted } = listQuerySchema.parse(req.query);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(await listLiveDocuments(req.user, { page, deleted: deleted === 'true' }));
    })
  )
  .post(
    csrfProtection(),
    rateLimit({ limit: 20, windowMs: 60_000, bucket: 'live-document-create' }),
    asyncHandler(async (req, res) => {
      res.status(201).json(await createLiveDocument(req.user, liveDocumentCreateSchema.parse(req.body)));
    })
  );

export const config = { api: { externalResolver: true } };

export default handler;
