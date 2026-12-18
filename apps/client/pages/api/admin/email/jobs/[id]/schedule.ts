import { emailJobRepository } from '@bike4mind/database';
import { ApiKeyScope, EmailJobStatus } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  assertCampaignSendAllowed,
  ConfirmRecipientCountSchema,
} from '@bike4mind/server-utils/email/campaignSendSafeguards';

const handler = adminApi({
  adminPermissions: { POST: 'settings:manage' },
  requiredScopes: [ApiKeyScope.ADMIN],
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

  // A scheduled job is a send: the scheduler enqueues it with its stored filter, never in test mode.
  // The count is confirmed now and stored; the scheduler re-checks the audience when it fires
  // (assertScheduledCampaignSendAllowed), and the edit route locks the audience until then.
  const sendCheck = await assertCampaignSendAllowed({
    jobId: id,
    category: job.category,
    filter: job.recipientFilter,
    testMode: false,
    confirmRecipientCount: confirmResult.data,
  });

  const updated = await emailJobRepository.claimForSchedule(id, job.updatedAt, {
    scheduledAt: scheduledDate,
    confirmedRecipientCount: sendCheck.internalOnly ? null : sendCheck.recipientCount,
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
      recipientCount: sendCheck.recipientCount,
      internalOnly: sendCheck.internalOnly,
    },
  });

  return res.json(updated);
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
