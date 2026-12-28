import { z } from 'zod';
import { orgArtifactAccessChangeSchema } from '@bike4mind/common';
import { changeOrgArtifactAccess } from '@bike4mind/server-utils/orgArtifacts/changes';
import { readOrgArtifactAccess } from '@bike4mind/server-utils/orgArtifacts/queries';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** Who can open an organization artifact. Both methods need Can manage. PUT changes one person, or everyone. */
const handler = baseApi({ auth: 'jwtOnly' })
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(await readOrgArtifactAccess(req.user, z.string().parse(req.query.id)));
    })
  )
  .put(
    csrfProtection(),
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const change = orgArtifactAccessChangeSchema.parse(req.body);
      await changeOrgArtifactAccess(req.user, z.string().parse(req.query.id), change);
      res.status(204).end();
    })
  );

export const config = { api: { externalResolver: true } };

export default handler;
