import { emailJobRepository, withTransaction } from '@bike4mind/database';
import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE, EmailJobOverallStatus, EmailJobStatus } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  assertBonusTokensResolvable,
  assertCampaignSendAllowed,
  campaignSenderOf,
} from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { z } from 'zod';

export const MAX_TEST_SEND_ADDRESSES = 10;

const TestSendBodySchema = z
  .object({
    // Omitted or empty: the signed-in caller's own address.
    testRecipients: z.array(z.string().trim().toLowerCase().email()).max(MAX_TEST_SEND_ADDRESSES).optional(),
  })
  .strict();

/**
 * POST /api/admin/email/jobs/:id/test-send
 *
 * Sends one test copy of the campaign to each test address, or to the caller when none is given. Unlike
 * the test mode of /send it needs no audience: each address is rendered with its own details (a matching
 * user or subscriber, else values derived from the address), never paired with a real recipient. The
 * subject is tagged [TEST], and test attempts never count toward the no-resend rule.
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const { id } = req.query as { id: string };

  const bodyResult = TestSendBodySchema.safeParse(req.body ?? {});
  if (!bodyResult.success) {
    throw new BadRequestError(`Invalid test send: ${bodyResult.error.issues.map(issue => issue.message).join('; ')}`);
  }
  const requested = bodyResult.data.testRecipients ?? [];
  const ownAddress: string[] = req.user.email ? [req.user.email] : [];
  const testRecipients = requested.length > 0 ? [...new Set(requested)] : ownAddress;
  if (testRecipients.length === 0) {
    throw new BadRequestError('Give at least one test address; your account has no email address.');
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

  const sendCheck = await assertCampaignSendAllowed({
    jobId: id,
    category: existingJob.category,
    filter: existingJob.recipientFilter,
    testMode: true,
    testRecipients,
    confirmRecipientCount: undefined,
    sender: campaignSenderOf(req),
  });

  const actingUserId = req.user.id;
  // startedAt anchors computed variables (offerEndsAt) for this run, as in send.ts.
  const claimedAt = new Date();
  const job = await withTransaction(async () => {
    const claimed = await emailJobRepository.claimForSending(
      id,
      { lastSentAt: claimedAt, startedAt: claimedAt, lastSentBy: actingUserId, startedBy: actingUserId },
      existingJob.updatedAt
    );
    if (!claimed) return null;

    await recordAdminActionFromRequest(req, {
      action: 'email.job.test_sent',
      target: { kind: 'settings', id, displayName: claimed.name },
      summary: `sent test of email job ${claimed.name}`,
      details: {
        templateId: claimed.templateId,
        testMode: true,
        audienceFree: true,
        testRecipientCount: testRecipients.length,
      },
    });
    return claimed;
  });
  if (!job) {
    const current = await emailJobRepository.findById(id);
    if (!current) {
      throw new NotFoundError('Job not found');
    }
    const running =
      current.overallStatus === EmailJobOverallStatus.SENDING ||
      current.status === EmailJobStatus.QUEUED ||
      current.status === EmailJobStatus.PROCESSING;
    if (!running) {
      throw new ConflictError('The campaign changed while the test send was being checked. Try again.');
    }
    throw new BadRequestError('Job is currently being sent. Please wait for it to complete or cancel it first.');
  }

  try {
    await sendToQueue(getSourceQueueUrl('emailJobQueue'), {
      jobId: id,
      ...(job.newsletterRevision && { newsletterRevision: job.newsletterRevision }),
      testMode: true,
      audienceFreeTest: true,
      testRecipients,
      testSubjectIndicator: true,
      triggeredBy: req.user.name || req.user.email,
      staffOnly: sendCheck.internalOnly,
    });
  } catch (error) {
    // Same release as send.ts: the committed claim would otherwise leave the job SENDING for good.
    // A timed-out call the queue did accept still runs the job, so this can allow a second claim; accepted as rare.
    await emailJobRepository.releaseSendingClaim(id, claimedAt, existingJob).catch(() => undefined);
    throw error;
  }

  return res.json({
    success: true,
    message: 'Test queued for sending',
    jobId: id,
    testRecipients,
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
