import { z } from 'zod';
import { EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { preflightEmailImages } from '@server/email/emailImagePreflight';

export const MAX_PREFLIGHT_HTML_CHARS = 500_000;

const bodySchema = z.object({ html: z.string().min(1).max(MAX_PREFLIGHT_HTML_CHARS) });

/** Checks that every image in an email body is reachable on this deployment's CDN or app host before it is sent. */
const handler = adminApi({
  // Same permission as the upload route (assets.ts); the editor shows both buttons together.
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  auth: 'jwtOnly',
}).post(async (req, res) => {
  const parsed = bodySchema.safeParse(req.body);
  if (!parsed.success) {
    throw new BadRequestError('html must be a non-empty string of at most 500000 characters');
  }
  const result = await preflightEmailImages(parsed.data.html);
  return res.json(result);
});

// sizeLimit must stay above the JSON body of MAX_PREFLIGHT_HTML_CHARS three-byte UTF-8 characters, or Next's 413
// fires before the schema's 400 for multibyte HTML under the character limit.
export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '1600kb' } } };

export default handler;
