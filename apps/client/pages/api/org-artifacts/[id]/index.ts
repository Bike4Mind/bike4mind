import { z } from 'zod';
import { orgArtifactUpdateSchema } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { deleteOrgArtifact, updateOrgArtifact } from '@bike4mind/server-utils/orgArtifacts/changes';
import { readOrgArtifact } from '@bike4mind/server-utils/orgArtifacts/queries';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { csrfProtection } from '@server/middlewares/csrfProtection';
import { sendMaybeGzip } from '@server/utils/sendMaybeGzip';

const idSchema = z.string();
const versionSchema = z.coerce.number().int().min(1).optional();

/** GET reads a version, PUT replaces the current one with one of the caller's own, DELETE can be restored. */
const handler = baseApi({ auth: 'jwtOnly' })
  .get(
    rateLimit({ limit: 120, windowMs: 60_000, bucket: 'org-artifact-read' }),
    asyncHandler<{}, unknown, unknown, { id?: string; version?: string }>(async (req, res) => {
      const version = versionSchema.parse(req.query.version);
      res.setHeader('Cache-Control', 'private, no-store');
      const artifact = await readOrgArtifact(req.user, idSchema.parse(req.query.id), version);
      return sendMaybeGzip(req, res, artifact, '/api/org-artifacts/[id]');
    })
  )
  .put(
    csrfProtection(),
    rateLimit({ limit: 20, windowMs: 60_000, bucket: 'org-artifact-update' }),
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const update = orgArtifactUpdateSchema.parse(req.body);
      res.json(await updateOrgArtifact(req.user, idSchema.parse(req.query.id), update));
    })
  )
  .delete(
    csrfProtection(),
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      await deleteOrgArtifact(req.user, idSchema.parse(req.query.id));
      res.status(204).end();
    })
  );

export const config = { api: { externalResolver: true } };

export default handler;
