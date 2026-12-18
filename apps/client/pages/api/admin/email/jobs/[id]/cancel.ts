import { emailJobRepository, emailSendAttemptRepository } from '@bike4mind/database';
import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE, EmailJobOverallStatus, EmailJobStatus } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { reconcileEmailJob } from '@bike4mind/server-utils/email/reconcileEmailJob';

const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const { id } = req.query as { id: string };
  const { recipientIds } = req.body as { recipientIds?: string[] };

  const job = await emailJobRepository.findById(id);
  if (!job) {
    throw new NotFoundError('Job not found');
  }

  // Can cancel while actively sending (to stop pending emails), or when scheduled/queued/processing.
  const canCancel =
    job.overallStatus === EmailJobOverallStatus.SENDING ||
    job.status === EmailJobStatus.SCHEDULED ||
    job.status === EmailJobStatus.QUEUED ||
    job.status === EmailJobStatus.PROCESSING;

  if (!canCancel) {
    throw new BadRequestError('Cannot cancel this campaign. It is not currently sending or scheduled.');
  }

  const cancelledCount = await emailSendAttemptRepository.cancelPendingAttempts(id, recipientIds);

  // Cancelling all pending marks the job CANCELLED/PARTIAL; cancelling specific recipients leaves status unchanged.
  if (!recipientIds) {
    await emailJobRepository.update({
      id,
      status: EmailJobStatus.CANCELLED,
      overallStatus: EmailJobOverallStatus.PARTIAL,
    });
  }
  await reconcileEmailJob(id);

  await recordAdminActionFromRequest(req, {
    action: 'email.job.cancelled',
    target: { kind: 'settings', id, displayName: job.name },
    summary: `cancelled ${cancelledCount} pending email(s) for job ${job.name}`,
    details: { cancelledCount, recipientCount: recipientIds?.length ?? null, wholeJob: !recipientIds },
  });

  return res.json({
    success: true,
    message: `Cancelled ${cancelledCount} pending email(s)`,
    cancelledCount,
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
