import { emailJobRepository } from '@bike4mind/database';
import { ApiKeyScope, EMAIL_CAMPAIGNS_SEND, EmailJobStatus } from '@bike4mind/common';
import { jobResponseFor } from '@bike4mind/server-utils/email/campaignRedaction';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  assertBonusTokensResolvable,
  assertCampaignSendAllowed,
  campaignSenderOf,
  ConfirmRecipientCountSchema,
} from '@bike4mind/server-utils/email/campaignSendSafeguards';

const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_SEND },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const { id } = req.query as { id: string };
  const { scheduledAt } = req.body as { scheduledAt: string };

  const confirmResult = ConfirmRecipientCountSchema.safeParse(req.body.confirmRecipientCount);
  if (!confirmResult.success) {
    throw new BadRequestError('confirmRecipientCount must be a whole number');
  }

  if (!scheduledAt) {
    throw new BadRequestError('scheduledAt is required');
  }

  const scheduledDate = new Date(scheduledAt);
  if (isNaN(scheduledDate.getTime())) {
    throw new BadRequestError('Invalid scheduledAt date');
  }

  if (scheduledDate <= new Date()) {
    throw new BadRequestError('scheduledAt must be in the future');
  }

  const job = await emailJobRepository.findById(id);
  if (!job) {
    throw new NotFoundError('Job not found');
  }

  if (job.status !== EmailJobStatus.DRAFT) {
    throw new BadRequestError('Can only schedule jobs in draft status');
  }

  // The scheduler sends the job as stored: a test-mode job as a test send to its test addresses, any
  // other as a real send whose count is confirmed now and stored. It re-checks when it fires
  // (assertScheduledCampaignSendAllowed), and the edit route locks audience and test mode until then.
  const testMode = Boolean(job.isTestMode);
  if (testMode && !job.testEmailAddresses?.length) {
    throw new BadRequestError('Test mode requires at least one test recipient email address.');
  }
  await assertBonusTokensResolvable({ id, templateId: job.templateId, subject: job.subject, variables: job.variables });

  const sendCheck = await assertCampaignSendAllowed({
    jobId: id,
    category: job.category,
    filter: job.recipientFilter,
    testMode,
    testRecipients: testMode ? job.testEmailAddresses : undefined,
    confirmRecipientCount: confirmResult.data,
    sender: campaignSenderOf(req),
  });

  const updated = await emailJobRepository.claimForSchedule(id, job.updatedAt, {
    scheduledAt: scheduledDate,
    confirmedRecipientCount: testMode || sendCheck.internalOnly ? null : sendCheck.recipientCount,
  });
  if (!updated) {
    throw new ConflictError('The campaign changed while it was being scheduled. Review it and schedule again.');
  }

  await recordAdminActionFromRequest(req, {
    action: 'email.job.scheduled',
    target: { kind: 'settings', id, displayName: job.name },
    summary: `scheduled email job ${job.name}`,
    details: {
      scheduledAt: scheduledDate.toISOString(),
      testMode,
      recipientCount: sendCheck.recipientCount,
      internalOnly: sendCheck.internalOnly,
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
