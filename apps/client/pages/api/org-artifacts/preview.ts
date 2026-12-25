import { orgArtifactPreviewSchema } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { previewOrgArtifact } from '@bike4mind/server-utils/orgArtifacts/queries';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';
import { sendMaybeGzip } from '@server/utils/sendMaybeGzip';

/** POST shows one of the caller's own artifacts as the organization would see it. It saves nothing. */
const handler = baseApi({ auth: 'jwtOnly' }).post(
  csrfProtection(),
  rateLimit({ limit: 60, windowMs: 60_000, bucket: 'org-artifact-preview' }),
  asyncHandler<{}, unknown, unknown, {}>(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return sendMaybeGzip(req, res, await previewOrgArtifact(req.user, orgArtifactPreviewSchema.parse(req.body)));
  })
);

export const config = { api: { externalResolver: true } };

export default handler;
