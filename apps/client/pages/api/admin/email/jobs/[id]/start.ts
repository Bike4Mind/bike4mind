import { emailJobRepository, withTransaction } from '@bike4mind/database';
import { ApiKeyScope, EMAIL_CAMPAIGNS_SEND, EmailJobOverallStatus, EmailJobStatus } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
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

  const confirmResult = ConfirmRecipientCountSchema.safeParse(req.body?.confirmRecipientCount);
  if (!confirmResult.success) {
    throw new BadRequestError('confirmRecipientCount must be a whole number');
  }

  const existingJob = await emailJobRepository.findById(id);
  if (!existingJob) {
    throw new NotFoundError('Job not found');
  }

  await assertBonusTokensResolvable({
    id,
    templateId: existingJob.templateId,
    subject: existingJob.subject,
    variables: existingJob.variables,
  });

  // The orchestrator sends a started job to its stored filter, never in test mode.
  const sendCheck = await assertCampaignSendAllowed({
    jobId: id,
    category: existingJob.category,
    filter: existingJob.recipientFilter,
    testMode: false,
    confirmRecipientCount: confirmResult.data,
    sender: campaignSenderOf(req),
  });

  const actingUserId = req.user.id;

  // Strict audit shares the claim transaction and runs before the enqueue, so a failed audit sends nothing.
  const job = await withTransaction(async () => {
    // Only if unchanged since the send check read it.
    const claimed = await emailJobRepository.claimForStart(
      id,
      { startedBy: actingUserId, startedAt: new Date() },
      existingJob.updatedAt
    );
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
    const current = await emailJobRepository.findById(id);
    if (!current) {
      throw new NotFoundError('Job not found');
    }
    if (current.overallStatus === EmailJobOverallStatus.SENDING) {
      throw new BadRequestError('Job is currently being sent. Please wait for it to complete or cancel it first.');
    }
    if (current.status === EmailJobStatus.DRAFT) {
      throw new ConflictError('The campaign changed while the send was being checked. Try again.');
    }
    throw new BadRequestError('Job has already been started');
  }

  // Send to job queue
  try {
    await sendToQueue(getSourceQueueUrl('emailJobQueue'), {
      jobId: id,
      ...(job.newsletterRevision && { newsletterRevision: job.newsletterRevision }),
      // The orchestrator refuses the send if its final recipients reach past what was authorized.
      staffOnly: sendCheck.internalOnly,
    });
  } catch (error) {
    // The claim committed QUEUED before the enqueue; hand it back to DRAFT so /start and /send accept it again.
    await emailJobRepository
      .transitionStatus(id, EmailJobStatus.QUEUED, EmailJobStatus.DRAFT, job.updatedAt, ['startedAt', 'startedBy'])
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
