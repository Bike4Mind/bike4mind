import { emailJobRepository, withTransaction } from '@bike4mind/database';
import { ApiKeyScope, EmailJobStatus } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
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

  const confirmResult = ConfirmRecipientCountSchema.safeParse(req.body?.confirmRecipientCount);
  if (!confirmResult.success) {
    throw new BadRequestError('confirmRecipientCount must be a whole number');
  }

  const existingJob = await emailJobRepository.findById(id);
  if (!existingJob) {
    throw new NotFoundError('Job not found');
  }

  // The orchestrator sends a started job to its stored filter, never in test mode.
  const sendCheck = await assertCampaignSendAllowed({
    jobId: id,
    category: existingJob.category,
    filter: existingJob.recipientFilter,
    testMode: false,
    confirmRecipientCount: confirmResult.data,
  });

  const actingUserId = req.user.id;

  // Strict audit shares the claim transaction and runs before the enqueue, so a failed audit sends nothing.
  const job = await withTransaction(async () => {
    const claimed = await emailJobRepository.claimForStart(id, { startedBy: actingUserId, startedAt: new Date() });
    if (!claimed) return null;

    await recordAdminActionFromRequest(req, {
      action: 'email.job.started',
      target: { kind: 'settings', id, displayName: claimed.name },
      summary: `started email job ${claimed.name}`,
      details: {
        templateId: claimed.templateId,
        recipientCount: sendCheck.recipientCount,
        internalOnly: sendCheck.internalOnly,
      },
    });

    return claimed;
  });
  if (!job) {
    if (!(await emailJobRepository.findById(id))) {
      throw new NotFoundError('Job not found');
    }
    throw new BadRequestError('Job has already been started');
  }

  // Send to job queue
  try {
    await sendToQueue(getSourceQueueUrl('emailJobQueue'), {
      jobId: id,
    });
  } catch (error) {
    // The claim committed QUEUED before the enqueue; hand it back to DRAFT so /start and /send accept it again.
    await emailJobRepository
      .transitionStatus(id, EmailJobStatus.QUEUED, EmailJobStatus.DRAFT, job.updatedAt)
      .catch(() => undefined);
    throw error;
  }

  return res.json({ success: true, message: 'Job queued for processing' });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
