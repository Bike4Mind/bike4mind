import { z } from 'zod';
import { deleteEarlierOrgArtifactVersions } from '@bike4mind/server-utils/orgArtifacts/changes';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** DELETE removes every version but the current one, for good. */
const handler = baseApi({ auth: 'jwtOnly' }).delete(
  csrfProtection(),
  asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
    res.json({ deleted: await deleteEarlierOrgArtifactVersions(req.user, z.string().parse(req.query.id)) });
  })
);

export const config = { api: { externalResolver: true } };

export default handler;
