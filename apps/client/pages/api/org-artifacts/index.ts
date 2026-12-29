import { z } from 'zod';
import { orgArtifactShareSchema } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { shareOrgArtifact } from '@bike4mind/server-utils/orgArtifacts/changes';
import { listOrgArtifacts } from '@bike4mind/server-utils/orgArtifacts/queries';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  deleted: z.enum(['true', 'false']).default('false'),
});

/**
 * GET lists the organization artifacts the caller can open. POST shares a copy of one of the caller's own
 * artifacts. A normal sign-in only, like every route here: no API key, OAuth token or impersonated session.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .get(
    asyncHandler(async (req, res) => {
      const { page, deleted } = listQuerySchema.parse(req.query);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(await listOrgArtifacts(req.user, { page, deleted: deleted === 'true' }));
    })
  )
  .post(
    csrfProtection(),
    rateLimit({ limit: 20, windowMs: 60_000, bucket: 'org-artifact-share' }),
    asyncHandler(async (req, res) => {
      res.status(201).json(await shareOrgArtifact(req.user, orgArtifactShareSchema.parse(req.body)));
    })
  );

export const config = { api: { externalResolver: true } };

export default handler;
