import { z } from 'zod';
import { orgArtifactUndoSchema } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { undoOrgArtifactUpdate } from '@bike4mind/server-utils/orgArtifacts/changes';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

/** POST undoes the latest update by saving the version before it as a new one. */
const handler = baseApi({ auth: 'jwtOnly' }).post(
  csrfProtection(),
  rateLimit({ limit: 20, windowMs: 60_000, bucket: 'org-artifact-undo' }),
  asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
    const { version } = orgArtifactUndoSchema.parse(req.body);
    res.json(await undoOrgArtifactUpdate(req.user, z.string().parse(req.query.id), version));
  })
);

export const config = { api: { externalResolver: true } };

export default handler;
