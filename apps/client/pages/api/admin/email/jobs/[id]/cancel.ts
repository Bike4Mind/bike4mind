import { emailJobRepository, emailSendAttemptRepository } from '@bike4mind/database';
import {
  ApiKeyScope,
  EMAIL_CAMPAIGNS_MANAGE,
  EmailJobOverallStatus,
  EmailJobStatus,
  type IEmailJobDocument,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { reconcileEmailJob } from '@bike4mind/server-utils/email/reconcileEmailJob';

const isUnstartedSchedule = (job: Pick<IEmailJobDocument, 'status' | 'overallStatus'>) =>
  job.status === EmailJobStatus.SCHEDULED && job.overallStatus !== EmailJobOverallStatus.SENDING;

const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const { id } = req.query as { id: string };
  const { recipientIds } = req.body as { recipientIds?: string[] };

  let job = await emailJobRepository.findById(id);
  if (!job) {
    throw new NotFoundError('Job not found');
  }

  // A schedule that has not started goes back to draft. If a send claims the job first, the re-read
  // job takes the in-flight cancel below.
  let returnedToDraft = false;
  if (!recipientIds && isUnstartedSchedule(job)) {
    returnedToDraft = await emailJobRepository.transitionStatus(
      id,
      EmailJobStatus.SCHEDULED,
      EmailJobStatus.DRAFT,
      job.updatedAt,
      ['scheduledAt', 'confirmedRecipientCount']
    );
    if (!returnedToDraft) {
      job = await emailJobRepository.findById(id);
      if (!job) {
        throw new NotFoundError('Job not found');
      }
      if (isUnstartedSchedule(job)) {
        throw new ConflictError('The campaign changed while it was being cancelled. Try again.');
      }
    }
  }

  // Skipped for a returned draft: it may already belong to a new send, and reconciling one that has
  // attempts from an earlier send could mark it completed.
  let cancelledCount = 0;
  if (!returnedToDraft) {
    // Can cancel while actively sending (to stop pending emails), or when scheduled/queued/processing.
    const canCancel =
      job.overallStatus === EmailJobOverallStatus.SENDING ||
      job.status === EmailJobStatus.SCHEDULED ||
      job.status === EmailJobStatus.QUEUED ||
      job.status === EmailJobStatus.PROCESSING;

    if (!canCancel) {
      throw new BadRequestError('Cannot cancel this campaign. It is not currently sending or scheduled.');
    }

    cancelledCount = await emailSendAttemptRepository.cancelPendingAttempts(id, recipientIds);

    // Cancelling all pending marks the job CANCELLED/PARTIAL; cancelling specific recipients leaves status unchanged.
    if (!recipientIds) {
      await emailJobRepository.update({
        id,
        status: EmailJobStatus.CANCELLED,
        overallStatus: EmailJobOverallStatus.PARTIAL,
      });
    }
    await reconcileEmailJob(id);
  }

  await recordAdminActionFromRequest(req, {
    action: 'email.job.cancelled',
    target: { kind: 'settings', id, displayName: job.name },
    summary: returnedToDraft
      ? `cancelled the schedule of email job ${job.name}`
      : `cancelled ${cancelledCount} pending email(s) for job ${job.name}`,
    details: { cancelledCount, recipientCount: recipientIds?.length ?? null, wholeJob: !recipientIds, returnedToDraft },
  });

  return res.json({
    success: true,
    message: returnedToDraft
      ? 'Cancelled the schedule and returned the campaign to draft'
      : `Cancelled ${cancelledCount} pending email(s)`,
    cancelledCount,
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
