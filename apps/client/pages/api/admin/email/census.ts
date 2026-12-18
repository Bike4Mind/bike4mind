import { EMAIL_CAMPAIGNS_READ, EmailCategory } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { configuredInternalStaffDomains } from '@bike4mind/server-utils/email/emailRecipients';
import { computeAudienceCensus } from '@bike4mind/server-utils/email/audienceCensus';
import { z } from 'zod';

const querySchema = z.object({
  category: z.enum(EmailCategory).default(EmailCategory.PRODUCT_UPDATE),
});

/**
 * GET /api/admin/email/census
 *
 * Counts of every live user by audience bucket, plus how many a send to the active-users segment
 * would reach. Counts only. Signed-in admins only: an API key is refused even with the admin scope.
 */
const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ },
}).get(async (req, res) => {
  if (req.apiKeyInfo) throw new ForbiddenError('The audience census is not available to API keys');

  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) throw new BadRequestError(`Invalid census request: ${parsed.error.message}`);

  const census = await computeAudienceCensus({
    staffDomains: configuredInternalStaffDomains(),
    category: parsed.data.category,
  });
  return res.json(census);
});

export default handler;
