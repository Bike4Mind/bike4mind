import {
  ApiKeyScope,
  EMAIL_CAMPAIGNS_MANAGE,
  EmailCategory,
  EmailRecipientFilterSchema,
  isInternalOnlyAudience,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import {
  configuredInternalStaffDomains,
  filterUnsubscribed,
  resolveRecipientsFromFilter,
} from '@bike4mind/server-utils/email/emailRecipients';
import { campaignSenderOf, maskEmailAddress } from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { z } from 'zod';

const PREVIEW_LIMIT = 100;

const bodySchema = z.object({
  recipientFilter: EmailRecipientFilterSchema,
  // Required so the count matches the send check, which always drops this category's unsubscribes.
  category: z.enum(EmailCategory),
});

/**
 * POST /api/admin/email/jobs/preview-recipients
 *
 * Counts and samples an audience with the same resolver the orchestrator sends with, so the count an
 * admin types to confirm a send is the count the send routes check (campaignSendSafeguards).
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const parsed = bodySchema.safeParse(req.body);
  if (!parsed.success) {
    throw new BadRequestError(`Invalid preview request: ${parsed.error.message}`);
  }
  const { recipientFilter, category } = parsed.data;

  const staffDomains = configuredInternalStaffDomains();
  const recipients = await resolveRecipientsFromFilter(recipientFilter, { staffDomains });
  const eligible = await filterUnsubscribed(recipients, category);
  // Whether a send to this audience skips the typed recipient-count confirmation.
  const internalOnly = isInternalOnlyAudience(
    recipientFilter,
    staffDomains,
    recipients.map(recipient => recipient.email)
  );
  // A key (an agent) sees who is in an audience outside the staff domains only as a count and masked samples.
  const masked = campaignSenderOf(req).actor !== 'session' && !internalOnly;

  return res.json({
    totalCount: recipients.length,
    eligibleCount: eligible.length,
    excludedCount: recipients.length - eligible.length,
    recipients: eligible
      .slice(0, PREVIEW_LIMIT)
      .map(({ id, email, name, type }) =>
        masked ? { id, email: maskEmailAddress(email), type } : { id, email, name, type }
      ),
    hasMore: eligible.length > PREVIEW_LIMIT,
    internalOnly,
    masked,
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
