import { emailJobRepository } from '@bike4mind/database';
import {
  ApiKeyScope,
  EMAIL_CAMPAIGNS_MANAGE,
  EMAIL_CAMPAIGNS_READ,
  EmailJobOverallStatus,
  EmailJobStatus,
  EmailRecipientFilterSchema,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { z } from 'zod';
import { definedKeys, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  assertMayChangeLiveCampaignContent,
  campaignSenderOf,
} from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { jobResponseFor } from '@bike4mind/server-utils/email/campaignRedaction';

// Reaches `BaseRepository.update` -> `$set`, so these cast before validators run. `isTestMode`
// and the `recipientFilter` booleans are Boolean-typed (throw `CastError kind='Boolean'` on 2,
// {} or []), and `testEmailAddresses` plus the filter's four id arrays are `[String]` (throw on
// an object element). `variables` is a `Map<String>`: a non-object there raises a TypeError
// rather than a CastError, so it answers 500 both before and after the narrowing -- validating
// it here is an improvement, not a regression fix, and is included because it is the same body.
// The recipient filter is the shared EmailRecipientFilterSchema, which also checks the addresses.
const updateBodySchema = z.object({
  name: z.string().optional(),
  subject: z.string().optional(),
  variables: z.record(z.string(), z.string()).optional(),
  recipientFilter: EmailRecipientFilterSchema.optional(),
  isTestMode: z.boolean().optional(),
  testEmailAddresses: z.array(z.string()).optional(),
});

// From schedule until the orchestrator has read the job, the audience and test mode are the ones the
// send checks confirmed (campaignSendSafeguards), so they cannot change underneath them.
const AUDIENCE_LOCKED_STATUSES: ReadonlySet<EmailJobStatus> = new Set([
  EmailJobStatus.SCHEDULED,
  EmailJobStatus.QUEUED,
  EmailJobStatus.PROCESSING,
]);

const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, PUT: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
})
  .get(async (req, res) => {
    const { id } = req.query as { id: string };

    const job = await emailJobRepository.findById(id);
    if (!job) {
      throw new NotFoundError('Job not found');
    }

    return res.json(jobResponseFor(req, job));
  })
  .put(async (req, res) => {
    const { id } = req.query as { id: string };

    const existing = await emailJobRepository.findById(id);
    if (!existing) {
      throw new NotFoundError('Job not found');
    }

    // Only block updates while actively sending (reusable campaigns can be edited anytime otherwise)
    if (existing.overallStatus === EmailJobOverallStatus.SENDING) {
      throw new BadRequestError('Cannot update campaign while sending is in progress');
    }

    const parsedBody = updateBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      throw new BadRequestError('Invalid request body');
    }
    const { name, subject, variables, recipientFilter, isTestMode, testEmailAddresses } = parsedBody.data;

    // The worker reads `variables` at send time, so changing them on a scheduled job changes what was approved.
    if (variables !== undefined && AUDIENCE_LOCKED_STATUSES.has(existing.status)) {
      assertMayChangeLiveCampaignContent(campaignSenderOf(req));
    }

    const changesSendTarget =
      recipientFilter !== undefined || isTestMode !== undefined || testEmailAddresses !== undefined;
    if (changesSendTarget && AUDIENCE_LOCKED_STATUSES.has(existing.status)) {
      throw new BadRequestError(
        existing.status === EmailJobStatus.SCHEDULED
          ? 'Cancel the schedule to change the audience or test mode of a scheduled campaign'
          : 'Cannot change the audience or test mode while the campaign is being queued'
      );
    }

    const updated = await emailJobRepository.update({
      id,
      ...(name !== undefined && { name }),
      ...(subject !== undefined && { subject }),
      ...(variables !== undefined && { variables }),
      ...(recipientFilter !== undefined && { recipientFilter }),
      ...(isTestMode !== undefined && { isTestMode }),
      ...(testEmailAddresses !== undefined && { testEmailAddresses }),
    });

    await recordAdminActionFromRequest(req, {
      action: 'email.job.updated',
      target: { kind: 'settings', id, displayName: updated?.name ?? existing.name },
      summary: `updated email job ${updated?.name ?? existing.name}`,
      details: {
        updatedFields: definedKeys(parsedBody.data),
      },
    });

    return res.json(updated && jobResponseFor(req, updated));
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
