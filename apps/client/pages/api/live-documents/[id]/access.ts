import { z } from 'zod';
import { liveDocumentAccessChangeSchema } from '@bike4mind/common';
import { changeLiveDocumentAccess } from '@bike4mind/server-utils/liveDocuments/changes';
import { readLiveDocumentAccess } from '@bike4mind/server-utils/liveDocuments/queries';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Who can open a document. Both methods need Can manage. PUT changes one person, or everyone. */
const handler = baseApi({ auth: 'jwtOnly' })
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(await readLiveDocumentAccess(req.user, z.string().parse(req.query.id)));
    })
  )
  .put(
    csrfProtection(),
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const change = liveDocumentAccessChangeSchema.parse(req.body);
      await changeLiveDocumentAccess(req.user, z.string().parse(req.query.id), change);
      res.status(204).end();
    })
  );

export const config = { api: { externalResolver: true } };

export default handler;
