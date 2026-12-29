import { emailJobRepository, withTransaction } from '@bike4mind/database';
import {
  ApiKeyScope,
  EMAIL_CAMPAIGNS_SEND,
  EmailJobOverallStatus,
  EmailJobStatus,
  EmailRecipientFilterSchema,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import {
  assertBonusTokensResolvable,
  assertCampaignSendAllowed,
  campaignSenderOf,
  ConfirmRecipientCountSchema,
} from '@bike4mind/server-utils/email/campaignSendSafeguards';

// The worker only enters test mode when the enqueued list is non-empty, so stored addresses must be merged in.
const getTestRecipients = (requested?: string[], stored?: string[]) => [
  ...new Set([...(requested || []), ...(stored || [])]),
];

/**
 * POST /api/admin/email/jobs/:id/send
 *
 * Send emails for a campaign. Unlike /start, this endpoint:
 * - Allows sending again while the campaign has not delivered to real recipients (e.g. after test sends)
 * - Supports partial sends (specific users only)
 * - Supports test mode (redirect to test recipients)
 * A send to anyone outside the staff domains needs `confirmRecipientCount` (see campaignSendSafeguards).
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_SEND },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const { id } = req.query as { id: string };
  const { testMode, testRecipients, testSubjectIndicator } = req.body;

  const recipientFilterResult = EmailRecipientFilterSchema.optional().safeParse(req.body.recipientFilter);
  if (!recipientFilterResult.success) {
    throw new BadRequestError(`Invalid recipientFilter: ${recipientFilterResult.error.message}`);
  }
  const recipientFilter = recipientFilterResult.data;

  const userIdsResult = z.array(z.string()).optional().safeParse(req.body.userIds);
  if (!userIdsResult.success) {
    throw new BadRequestError('userIds must be a list of user ids');
  }
  const userIds = userIdsResult.data;

  const confirmResult = ConfirmRecipientCountSchema.safeParse(req.body.confirmRecipientCount);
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

  // Resolved before the claim so the transaction never waits on recipient resolution.
  const sendCheck = await assertCampaignSendAllowed({
    jobId: id,
    category: existingJob.category,
    // Same precedence as the orchestrator: the form's filter wins over the stored one.
    filter: recipientFilter || existingJob.recipientFilter,
    userIds,
    testMode: Boolean(testMode),
    testRecipients: testMode ? getTestRecipients(testRecipients, existingJob.testEmailAddresses) : undefined,
    confirmRecipientCount: confirmResult.data,
    sender: campaignSenderOf(req),
  });

  const actingUserId = req.user.id;
  const claimedAt = new Date();

  // The audit and real send claim commit together before enqueue. Tests only read the job.
  const job = await withTransaction(async () => {
    // Atomically claim the job for sending (prevents duplicate sends from concurrent requests), only if it
    // is unchanged since the send check read it.
    // A test run only checks the job is sendable, so the job keeps its status and run anchors.
    const claimed = testMode
      ? await emailJobRepository.findSendable(id, existingJob.updatedAt)
      : await emailJobRepository.claimForSending(
          id,
          { lastSentAt: claimedAt, startedAt: claimedAt, lastSentBy: actingUserId, startedBy: actingUserId },
          existingJob.updatedAt
        );
    if (!claimed) return null;

    if (testMode) {
      if (getTestRecipients(testRecipients, claimed.testEmailAddresses).length === 0) {
        throw new BadRequestError('Test mode requires at least one test recipient email address.');
      }
    }

    await recordAdminActionFromRequest(req, {
      action: testMode ? 'email.job.test_sent' : 'email.job.sent',
      target: { kind: 'settings', id, displayName: claimed.name },
      summary: `${testMode ? 'sent test of' : 'sent'} email job ${claimed.name}`,
      details: {
        templateId: claimed.templateId,
        testMode: Boolean(testMode),
        recipientFilter: recipientFilter
          ? {
              all: recipientFilter.all ?? false,
              allUsers: recipientFilter.allUsers ?? false,
              allSubscribers: recipientFilter.allSubscribers ?? false,
              segment: recipientFilter.segment ?? null,
              userIdCount: recipientFilter.userIds?.length ?? 0,
              subscriberIdCount: recipientFilter.subscriberIds?.length ?? 0,
              specificEmailCount: recipientFilter.specificEmails?.length ?? 0,
            }
          : null,
        userIdCount: userIds ? userIds.length : null,
        testRecipientCount: testMode ? getTestRecipients(testRecipients, claimed.testEmailAddresses).length : 0,
        recipientCount: sendCheck.recipientCount,
        internalOnly: sendCheck.internalOnly,
      },
    });

    return claimed;
  });
  if (!job) {
    // The job was deleted, edited since the check, or is already sending
    const current = await emailJobRepository.findById(id);
    if (!current) {
      throw new NotFoundError('Job not found');
    }
    const running =
      current.overallStatus === EmailJobOverallStatus.SENDING ||
      current.status === EmailJobStatus.QUEUED ||
      current.status === EmailJobStatus.PROCESSING;
    if (!running) {
      throw new ConflictError('The campaign changed while the send was being checked. Try again.');
    }
    throw new BadRequestError('Job is currently being sent. Please wait for it to complete or cancel it first.');
  }

  // Queue the job for processing
  // The orchestrator will handle the actual sending
  try {
    await sendToQueue(getSourceQueueUrl('emailJobQueue'), {
      jobId: id,
      ...(job.newsletterRevision && { newsletterRevision: job.newsletterRevision }),
      ...(testMode && {
        testRun: { id: randomUUID(), requestedAt: claimedAt.toISOString(), jobUpdatedAt: job.updatedAt.toISOString() },
      }),
      // Send options
      userIds,
      testMode: testMode || false,
      testRecipients: testMode ? getTestRecipients(testRecipients, job.testEmailAddresses) : testRecipients || [],
      testSubjectIndicator: testSubjectIndicator !== false, // Default to true
      triggeredBy: req.user.name || req.user.email,
      // Pass recipient filter from form to ensure we use current state, not stale job data
      recipientFilter: recipientFilter || undefined,
      // The orchestrator refuses the send if its final recipients reach past what was authorized.
      staffOnly: sendCheck.internalOnly,
    });
  } catch (error) {
    // The claim committed before the enqueue; without this release the job stays SENDING and /send,
    // /start and the scheduler all refuse it. If the queue accepted the message and only the call failed
    // (a client timeout), the orchestrator still runs the job and this release allows a second claim; accepted as rare.
    if (!testMode) await emailJobRepository.releaseSendingClaim(id, claimedAt, existingJob).catch(() => undefined);
    throw error;
  }

  return res.json({
    success: true,
    message: 'Job queued for sending',
    jobId: id,
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
