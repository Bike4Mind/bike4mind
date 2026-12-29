import { emailJobRepository, emailSendAttemptRepository, emailTemplateRepository } from '@bike4mind/database';
import {
  EmailJobStatus,
  EmailJobOverallStatus,
  EmailSendStatus,
  EmailRecipientFilterSchema,
  isInternalStaffEmail,
  type IEmailSendAttempt,
} from '@bike4mind/common';
import {
  configuredInternalStaffDomains,
  filterUnsubscribed,
  resolveRecipientsForUserIds,
  resolveRecipientsFromFilter,
  type EmailRecipient,
} from '@bike4mind/server-utils/email/emailRecipients';
import { dispatchWithLogger } from '@bike4mind/server-utils/queueHandlers/utils';
import { buildWebVersionSnapshot } from '@bike4mind/server-utils/email/renderCampaign';
import { campaignBonusVariables } from '@bike4mind/server-utils/gearPromotions/campaignPools';
import { dedupeTestRecipients } from './emailTestRecipients';
import { SQSClient, SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { Resource } from 'sst';
import { z } from 'zod';
import { createHash, randomUUID } from 'crypto';

const JobStartPayload = z
  .object({
    jobId: z.string(),
    newsletterRevision: z.uuid().optional(),
    // Reusable campaign options
    userIds: z.array(z.string()).optional(),
    testMode: z.boolean().optional(),
    testRecipients: z.array(z.string()).optional(),
    testSubjectIndicator: z.boolean().optional(),
    // Scheduled tests and older queue messages lack this field and own a campaign claim.
    testRun: z.object({ id: z.uuid(), requestedAt: z.iso.datetime(), jobUpdatedAt: z.iso.datetime() }).optional(),
    // Test send that ignores the audience: each test address is rendered as itself (see /test-send).
    audienceFreeTest: z.boolean().optional(),
    triggeredBy: z.string().optional(),
    // The route or scheduler authorized an internal-only send, so every final recipient must be on a staff
    // domain; the audience could have changed between that check and this read.
    staffOnly: z.boolean().optional(),
    // Recipient filter override (uses current form state instead of stale job data)
    recipientFilter: EmailRecipientFilterSchema.optional(),
  })
  .refine(payload => !payload.testRun || payload.testMode === true);

// Batch sizes for scalable processing
const EMAILS_PER_BATCH = 25; // Number of emails per SQS message/batch
const SQS_BATCH_SIZE = 10; // Max SQS messages per SendMessageBatch call (AWS limit)

export type Recipient = EmailRecipient;

interface SendAttemptOptions {
  isTestEmail: boolean;
  testSubjectIndicator: boolean;
  isStaffOnly: boolean;
  sentBy?: string;
  staffDomains: readonly string[];
  webVersionCandidateId: string | null;
  testRun?: { id: string; requestedAt: Date };
}

export const dispatch = dispatchWithLogger(async (event, context, logger) => {
  const { body } = event.Records[0];
  const payload = JobStartPayload.parse(JSON.parse(body));
  const {
    jobId,
    newsletterRevision,
    userIds,
    testMode,
    testRecipients,
    testSubjectIndicator,
    testRun,
    audienceFreeTest,
    triggeredBy,
    staffOnly,
    recipientFilter: payloadRecipientFilter,
  } = payload;

  logger.updateMetadata({ jobId, testMode: testMode || false });
  logger.info('Starting email job orchestration');

  // 1. Get job and validate
  const job = await emailJobRepository.findById(jobId);
  if (!job) {
    logger.error('Job not found');
    return;
  }
  if (job.newsletterRevision !== newsletterRevision || job.status === EmailJobStatus.CANCELLED) {
    logger.info('Campaign changed or was cancelled, skipping queued run');
    return;
  }

  // Note: We don't check if already SENDING here because the /send API endpoint
  // sets the status to SENDING before queuing the message. The API endpoint
  // already prevents concurrent sends by checking overallStatus before allowing a new send.

  // A failed real run stays queued for retry, so a later failed test must not hide it.
  const realRunFailed = job.status === EmailJobStatus.FAILED && job.onlyTestRunsFailed !== true;
  const onlyTestRunsFailed = Boolean(testMode) && !realRunFailed && job.onlyTestRunsFailed !== false;

  // 2. Get template
  const template = await emailTemplateRepository.findById(job.templateId);
  if (!template) {
    logger.error('Template not found');
    // status too: a /start or scheduler run is still QUEUED here, and a QUEUED job cannot be sent again.
    if (!testRun) await emailJobRepository.failOrchestration(jobId, newsletterRevision, onlyTestRunsFailed);
    return;
  }

  // A manual test has no claim to advance. Scheduled and already-queued claimed tests still do.
  if (!testRun && !(await emailJobRepository.markOrchestrationProcessing(jobId, newsletterRevision))) {
    logger.info('Campaign changed or was cancelled while loading the template, skipping queued run');
    return;
  }

  try {
    // A job created before web versions gets its token here, before the batch worker renders {{webVersionUrl}}.
    if (!testRun && !job.webVersionToken) await emailJobRepository.ensureWebVersionToken(jobId);

    // 4. Build recipient list based on payload options
    let recipients: Recipient[];

    // Use payload recipientFilter if provided, otherwise fall back to job's recipientFilter
    const effectiveRecipientFilter = payloadRecipientFilter || job.recipientFilter;
    // An empty list makes either segment throw, which fails the job loudly below.
    const staffDomains = configuredInternalStaffDomains();

    // Option 0: Audience-free test - every test address gets one email rendered with its own details
    // (a matching user or subscriber, else values derived from the address); no real recipient is read.
    if (testMode && audienceFreeTest) {
      recipients = await buildAudienceFreeTestRecipients(testRecipients ?? [], staffDomains);
      logger.info(`Audience-free test: sending ${recipients.length} email(s)`);
    }
    // Option 1: Test mode with test recipients - redirect all emails to test addresses
    else if (testMode && testRecipients?.length) {
      // Build the real recipient list first to get "originalRecipient" info
      const realRecipients = userIds?.length
        ? await resolveRecipientsForUserIds(userIds)
        : await resolveRecipientsFromFilter(effectiveRecipientFilter, { staffDomains, logger });

      const uniqueTestRecipients = dedupeTestRecipients(testRecipients);
      recipients = buildTestRecipients(realRecipients, uniqueTestRecipients);
      logger.info(
        `Test mode: ${realRecipients.length} real recipients, sending ${recipients.length} email(s) to ${uniqueTestRecipients.length} test address(es)`
      );
    } else if (testMode) {
      recipients = [];
    }
    // Option 2: Specific userIds provided (partial send)
    else if (userIds?.length) {
      recipients = await resolveRecipientsForUserIds(userIds);
      logger.info(`Sending to ${recipients.length} specific users`);
    }
    // Option 3: Use recipientFilter (full send)
    else {
      recipients = await resolveRecipientsFromFilter(effectiveRecipientFilter, { staffDomains, logger });
      logger.info(`Found ${recipients.length} total recipients from filter`);
    }

    // 5. Filter out unsubscribed recipients (skip for test mode)
    let eligibleRecipients: Recipient[];
    if (testMode) {
      eligibleRecipients = recipients;
      logger.info(`Test mode: skipping unsubscribe filtering`);
    } else {
      eligibleRecipients = await filterUnsubscribed(recipients, job.category);
      logger.info(`${eligibleRecipients.length} eligible recipients after filtering unsubscribes`);
    }

    if (staffOnly) {
      const outside = eligibleRecipients.filter(recipient => !isInternalStaffEmail(recipient.email, staffDomains));
      if (outside.length > 0) {
        // Deterministic, so retrying cannot help: fail the run and return instead of throwing.
        logger.error(
          `Refusing an internal-only send: ${outside.length} final recipient(s) are outside the staff domains`
        );
        if (!testRun) await emailJobRepository.failOrchestration(jobId, newsletterRevision, onlyTestRunsFailed);
        return;
      }
    }

    if (eligibleRecipients.length === 0) {
      if (testRun) {
        logger.info('No test recipients, nothing to send');
        return;
      }
      logger.info('No eligible recipients, marking send as complete');
      await emailJobRepository.update({
        id: jobId,
        status: EmailJobStatus.COMPLETED,
        overallStatus: EmailJobOverallStatus.COMPLETE,
        completedAt: new Date(),
      });
      return;
    }

    if (testRun) {
      const current = await emailJobRepository.findSendable(jobId, new Date(testRun.jobUpdatedAt));
      if (
        !current ||
        current.status === EmailJobStatus.CANCELLED ||
        current.newsletterRevision !== newsletterRevision
      ) {
        logger.info('Campaign changed or a send started, skipping queued manual test');
        return;
      }
    }

    // Capture the neutral run-start render once. Only a confirmed transport result for one of
    // this run's outside recipients can make it the stable public version.
    let webVersionCandidateId: string | null = null;
    if (
      !testMode &&
      !audienceFreeTest &&
      !staffOnly &&
      eligibleRecipients.some(
        recipient => !recipient.isTestEmail && !isInternalStaffEmail(recipient.email, staffDomains)
      )
    ) {
      const appUrl = process.env.APP_URL;
      const bonus = appUrl
        ? await campaignBonusVariables({ channel: 'email', id: jobId }, appUrl)
        : { gearLinks: {}, deadlines: {} };
      webVersionCandidateId = await emailJobRepository.createWebVersionCandidate(
        jobId,
        buildWebVersionSnapshot({
          job,
          template,
          sentAt: job.startedAt ?? new Date(),
          gearLinks: bonus.gearLinks,
          bonusDeadlines: bonus.deadlines,
        })
      );
    }

    // 6. Create send attempts with test mode info
    const attempts = await createSendAttempts(jobId, eligibleRecipients, {
      isTestEmail: testMode || false,
      testSubjectIndicator: testSubjectIndicator || false,
      isStaffOnly: staffOnly ?? false,
      staffDomains,
      webVersionCandidateId,
      sentBy: triggeredBy,
      testRun: testRun && { id: testRun.id, requestedAt: new Date(testRun.requestedAt) },
    });
    logger.info(`Created ${attempts.length} send attempts`);

    // 7. Update job recipient count (increment for reusable campaigns); test attempts stay out of progress
    if (!testMode) {
      await emailJobRepository.update({
        id: jobId,
        recipientCount: (job.recipientCount || 0) + attempts.length,
      });
    }

    // 8. Fan out to batch queue using SQS batch sending for efficiency
    const batches = chunkArray(attempts, EMAILS_PER_BATCH);
    logger.info(`Fanning out ${batches.length} batches to queue (${attempts.length} total emails)`);

    const sqs = new SQSClient({});
    const queueUrl = Resource.emailBatchQueue.url;

    // Send batches in groups of SQS_BATCH_SIZE (AWS limit is 10 per SendMessageBatch)
    for (let batchSetIndex = 0; batchSetIndex < batches.length; batchSetIndex += SQS_BATCH_SIZE) {
      const batchSet = batches.slice(batchSetIndex, batchSetIndex + SQS_BATCH_SIZE);

      const entries = batchSet.map((batch, indexInSet) => {
        const globalBatchIndex = batchSetIndex + indexInSet;
        return {
          Id: `batch-${jobId.slice(-8)}-${globalBatchIndex}`,
          MessageBody: JSON.stringify({
            jobId,
            newsletterRevision,
            testJobUpdatedAt: testRun?.jobUpdatedAt,
            attemptIds: batch.map(a => a.id),
            templateId: template.id,
            batchIndex: globalBatchIndex,
            totalBatches: batches.length,
          }),
        };
      });

      const result = await sqs.send(
        new SendMessageBatchCommand({
          QueueUrl: queueUrl,
          Entries: entries,
        })
      );
      if (testRun && result.Failed?.length) {
        throw new Error(`Failed to enqueue ${result.Failed.length} manual test batch(es)`);
      }

      logger.info(
        `Queued batch set ${Math.floor(batchSetIndex / SQS_BATCH_SIZE) + 1}/${Math.ceil(batches.length / SQS_BATCH_SIZE)} with ${entries.length} batches`
      );
    }

    logger.info(`Successfully queued ${batches.length} batches for parallel processing`);
  } catch (error) {
    logger.error('Failed to orchestrate email job', error);
    if (!testRun) await emailJobRepository.failOrchestration(jobId, newsletterRevision, onlyTestRunsFailed);
    throw error;
  }
});

// Caps fan-out at the number of test addresses so each test address receives
// exactly one email, regardless of how large the real audience is.
// Preserves original recipient ID/type for personalization, paired 1:1 with a test address.
// Input is pre-deduped (dispatch runs dedupeTestRecipients; see the dedupe regression
// test); the internal normalize below is kept for direct callers.
export function buildTestRecipients(realRecipients: Recipient[], testRecipients: string[]): Recipient[] {
  const sampleSize = Math.min(realRecipients.length, testRecipients.length);
  const recipients: Recipient[] = [];

  for (let i = 0; i < sampleSize; i++) {
    const realRecipient = realRecipients[i];
    const testEmail = testRecipients[i];
    recipients.push({
      id: realRecipient.id,
      type: realRecipient.type,
      email: testEmail.toLowerCase().trim(),
      originalRecipient: realRecipient.email,
      isTestEmail: true,
    });
  }

  return recipients;
}

export async function buildAudienceFreeTestRecipients(
  testRecipients: string[],
  staffDomains: readonly string[]
): Promise<Recipient[]> {
  const specificEmails = dedupeTestRecipients(testRecipients);
  if (specificEmails.length === 0) return [];
  const recipients = await resolveRecipientsFromFilter({ specificEmails }, { staffDomains });
  return recipients.map(recipient => ({ ...recipient, isTestEmail: true }));
}

async function createSendAttempts(
  jobId: string,
  recipients: Recipient[],
  options: SendAttemptOptions
): Promise<Array<{ id: string }>> {
  const attempts: Array<{ id: string }> = [];

  for (const recipient of recipients) {
    const webVersionCandidateId =
      !recipient.isTestEmail && !isInternalStaffEmail(recipient.email, options.staffDomains)
        ? options.webVersionCandidateId
        : null;
    const input = {
      jobId,
      recipientId: recipient.id,
      recipientType: recipient.type,
      recipientEmail: recipient.email,
      status: EmailSendStatus.PENDING,
      trackingToken: randomUUID(),
      retryCount: 0,
      isTestEmail: recipient.isTestEmail || options.isTestEmail,
      originalRecipient: recipient.originalRecipient,
      testSubjectIndicator: options.testSubjectIndicator,
      isStaffOnly: options.isStaffOnly,
      sentBy: options.sentBy,
      webVersionCandidateId,
    } satisfies IEmailSendAttempt;
    const testRun = options.testRun;
    const attempt = testRun
      ? await emailSendAttemptRepository.findOrCreateTestAttempt(
          createHash('sha256')
            .update(JSON.stringify([jobId, testRun.id, recipient.email]))
            .digest('hex')
            .slice(0, 24),
          { ...input, testRequestedAt: testRun.requestedAt }
        )
      : await emailSendAttemptRepository.create(input);
    attempts.push({ id: attempt.id });
  }

  return attempts;
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}
