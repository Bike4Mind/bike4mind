import { z } from 'zod';
import { ApiKeyScope } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { preflightEmailImages } from '@server/email/emailImagePreflight';

export const MAX_PREFLIGHT_HTML_CHARS = 500_000;

const bodySchema = z.object({ html: z.string().min(1).max(MAX_PREFLIGHT_HTML_CHARS) });

/** Checks that every image in an email body is reachable on this deployment's CDN before it is sent. */
const handler = adminApi({
  adminPermissions: { POST: 'settings:manage' },
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(async (req, res) => {
  const parsed = bodySchema.safeParse(req.body);
  if (!parsed.success) {
    throw new BadRequestError('html must be a non-empty string of at most 500000 characters');
  }
  const result = await preflightEmailImages(parsed.data.html);
  return res.json(result);
});

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '600kb' } } };

export default handler;
