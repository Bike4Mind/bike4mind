import { z } from 'zod';
import { restoreLiveDocument } from '@bike4mind/server-utils/liveDocuments/changes';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** POST brings back a deleted document, with the access it had, within 30 days. */
const handler = baseApi({ auth: 'jwtOnly' }).post(
  csrfProtection(),
  asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
    await restoreLiveDocument(req.user, z.string().parse(req.query.id));
    res.status(204).end();
  })
);

export const config = { api: { externalResolver: true } };

export default handler;
