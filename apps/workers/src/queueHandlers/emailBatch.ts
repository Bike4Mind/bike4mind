import { emailJobRepository, emailSendAttemptRepository, emailTemplateRepository } from '@bike4mind/database';
import {
  EmailJobStatus,
  EmailSendStatus,
  IEmailTemplateDocument,
  IEmailSendAttemptDocument,
  requireEnv,
} from '@bike4mind/common';
import { dispatchWithLogger } from '@bike4mind/server-utils/queueHandlers/utils';
import { queuedMailer } from '@bike4mind/server-utils/utils/mailer/queuedMailer';
import { resolveCampaignSender, resolveSendingPolicy } from '@bike4mind/server-utils/utils/mailer/sender';
import { campaignUnsubscribeHeaders } from '@bike4mind/server-utils/email/campaignUnsubscribe';
import { renderCampaignForRecipient } from '@bike4mind/server-utils/email/renderCampaign';
import { reconcileEmailJob } from '@bike4mind/server-utils/email/reconcileEmailJob';
import {
  campaignBonusVariables,
  findUnresolvedBonusTokens,
  unresolvableBonusTokens,
} from '@bike4mind/server-utils/gearPromotions/campaignPools';
import { campaignContentTexts } from '@bike4mind/server-utils/email/campaignContent';
import {
  acquireSendSlot,
  CAMPAIGN_RATE_SHARE,
  EMAIL_PUBLISH_RATE_KEY,
} from '@bike4mind/server-utils/utils/mailer/sendRateLimiter';
import type { Context, SQSBatchResponse } from 'aws-lambda';
import { z } from 'zod';

const BatchPayload = z.object({
  jobId: z.string(),
  newsletterRevision: z.uuid().optional(),
  testJobUpdatedAt: z.iso.datetime().optional(),
  attemptIds: z.array(z.string()),
  templateId: z.string(),
  batchIndex: z.number().optional(),
  totalBatches: z.number().optional(),
});

// Process emails in parallel chunks to avoid overwhelming the mailer
const PARALLEL_SEND_SIZE = 5;
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000; // 1 second delay between retries
// An attempt's send lease (ms). Longer than the emailBatchQueue Lambda timeout, and the queue's visibility
// timeout must cover timeout + lease (both in infra/emailMarketing.ts).
export const SEND_LEASE_MS = 150_000;
// The furthest out a publish slot is taken; also capped by the invocation's remaining time.
const PUBLISH_SLOT_MAX_WAIT_MS = 20_000;
// Time kept back from slot waits for the publishes, status writes and the reconciliation (ms).
const INVOCATION_TAIL_MS = 30_000;

type AttemptOutcome = 'sent' | 'failed' | 'busy' | 'skipped';

/** Longest slot wait this invocation can still afford; 0 or less means stop taking slots. */
function publishWaitBudgetMs(context: Partial<Context> | undefined): number {
  const remaining =
    typeof context?.getRemainingTimeInMillis === 'function' ? context.getRemainingTimeInMillis() : Infinity;
  return Math.min(PUBLISH_SLOT_MAX_WAIT_MS, remaining - INVOCATION_TAIL_MS);
}

export const dispatch = dispatchWithLogger<SQSBatchResponse>(async (event, context, logger) => {
  // Process all SQS records in this invocation (supports batch processing). The queue is
  // subscribed with batch.partialResponses: true, so a per-record failure is reported here
  // instead of swallowed, letting SQS retry/DLQ just that record.
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
  for (const record of event.Records) {
    try {
      const body = JSON.parse(record.body);
      const { jobId, newsletterRevision, testJobUpdatedAt, attemptIds, templateId, batchIndex, totalBatches } =
        BatchPayload.parse(body);

      logger.updateMetadata({
        jobId,
        batchSize: attemptIds.length,
        batchIndex: batchIndex ?? 0,
        totalBatches: totalBatches ?? 1,
      });
      logger.info(`Processing email batch ${(batchIndex ?? 0) + 1}/${totalBatches ?? 1}`);

      const job = await emailJobRepository.findById(jobId);
      if (!job) {
        logger.error('Job not found');
        continue;
      }

      if (job.newsletterRevision !== newsletterRevision || job.status === EmailJobStatus.CANCELLED) {
        if (testJobUpdatedAt) await emailSendAttemptRepository.cancelStaleManualTestBatch(jobId, attemptIds);
        logger.info('Campaign changed or was cancelled, skipping batch');
        continue;
      }

      const template = await emailTemplateRepository.findById(templateId);
      if (!template) {
        logger.error('Template not found');
        continue;
      }
      // The template can be rewritten between the two reads. Confirm they belong to the same revision.
      if (testJobUpdatedAt || template.newsletterIssueId || newsletterRevision) {
        const current = await emailJobRepository.findById(jobId);
        if (
          !current ||
          current.newsletterRevision !== newsletterRevision ||
          current.status === EmailJobStatus.CANCELLED ||
          (testJobUpdatedAt !== undefined && current.updatedAt.toISOString() !== testJobUpdatedAt)
        ) {
          if (testJobUpdatedAt) await emailSendAttemptRepository.cancelStaleManualTestBatch(jobId, attemptIds);
          logger.info('Campaign changed or was cancelled while loading the template, skipping batch');
          continue;
        }
      }

      // Read once per record: the global sender and the campaign domain lists are admin settings.
      const policy = await resolveSendingPolicy();
      const resolvedSender = resolveCampaignSender(template, policy);
      const sender = resolvedSender.from || policy.sendingFrom ? resolvedSender : undefined;

      // Once per batch: the campaign's bonus links and deadlines ({{gearLink}}, {{bonusEndsAt}}, ...).
      // Without APP_URL nothing renders anyway (renderCampaignForRecipient requires it per attempt).
      const appUrl = process.env.APP_URL;
      const bonusVariables = appUrl
        ? await campaignBonusVariables({ channel: 'email', id: jobId }, appUrl)
        : { gearLinks: {}, deadlines: {} };
      // A bonus can change after the send routes validated it. Only a successful bonus lookup can
      // prove the content is invalid. Missing APP_URL is a retriable configuration error at render.
      const unresolvedTokens = appUrl
        ? unresolvableBonusTokens(bonusVariables.deadlines, ...campaignContentTexts(job, template))
        : [];
      if (unresolvedTokens.length) logger.error(unresolvedBonusMessage(unresolvedTokens));
      const bonusContent = { ...bonusVariables, unresolvedTokens };

      // Fetch all attempts upfront for efficiency
      const attempts = await Promise.all(attemptIds.map(id => emailSendAttemptRepository.findById(id)));

      // PROCESSING is included so a redelivery finishes what a crashed or failed invocation left;
      // claimForSend decides whether it may be sent again.
      const openAttempts = attempts.filter(
        (a): a is IEmailSendAttemptDocument =>
          a !== null && (a.status === EmailSendStatus.PENDING || a.status === EmailSendStatus.PROCESSING)
      );

      if (openAttempts.length === 0) {
        logger.info('No pending attempts in this batch, skipping');
        continue;
      }

      logger.info(`Processing ${openAttempts.length} pending emails`);

      let sentCount = 0;
      let failedCount = 0;
      let unresolvedCount = 0;

      for (let i = 0; i < openAttempts.length; i += PARALLEL_SEND_SIZE) {
        const publishMaxWaitMs = publishWaitBudgetMs(context);
        if (publishMaxWaitMs <= 0) {
          unresolvedCount += openAttempts.length - i;
          break;
        }
        const chunk = openAttempts.slice(i, i + PARALLEL_SEND_SIZE);

        const results = await Promise.allSettled(
          chunk.map(attempt => processAttempt(attempt, job, template, sender, logger, publishMaxWaitMs, bonusContent))
        );

        for (const result of results) {
          if (result.status === 'rejected') {
            logger.error(`Email attempt left unresolved: ${errorMessage(result.reason)}`);
            unresolvedCount++;
          } else if (result.value === 'sent') {
            sentCount++;
          } else if (result.value === 'failed') {
            failedCount++;
          } else if (result.value === 'busy') {
            unresolvedCount++;
          }
        }
      }

      logger.info(
        `Batch ${(batchIndex ?? 0) + 1} complete: ${sentCount} queued, ${failedCount} failed, ${unresolvedCount} unresolved`
      );

      if (openAttempts.some(attempt => !attempt.testRequestedAt)) await reconcileEmailJob(jobId);

      if (unresolvedCount > 0) {
        // Redeliver the original record. Attempts that already published are skipped on the next
        // invocation, and SQS bounds retries for batches that repeatedly run out of time or fail.
        throw new Error(`${unresolvedCount} attempt(s) unresolved in this batch`);
      }
    } catch (error) {
      logger.error('Failed to process batch record', error);
      // Report this record as failed so SQS retries/DLQs it; keep processing the rest.
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
});

/**
 * Sends one attempt at most once per claim. Only the mailer call is retried: once the mailer has
 * accepted the mail, a failing status write is retried on its own and never triggers another send.
 * Rejects when the attempt is left PROCESSING, so the SQS record fails and is redelivered.
 */
async function processAttempt(
  attempt: IEmailSendAttemptDocument,
  job: Parameters<typeof renderCampaignForRecipient>[0]['job'] & { startedAt?: Date | null },
  template: IEmailTemplateDocument,
  sender: { from?: string; replyTo?: string } | undefined,
  logger: { error: (msg: string) => void; info: (msg: string) => void },
  publishMaxWaitMs: number,
  bonusContent: Awaited<ReturnType<typeof campaignBonusVariables>> & { unresolvedTokens: readonly string[] }
): Promise<AttemptOutcome> {
  const startRetryCount = attempt.retryCount || 0;

  // An earlier invocation got the mail accepted but could not write its status: finish that write.
  if (attempt.status === EmailSendStatus.PROCESSING && attempt.sendAccepted?.at) {
    await recordAccepted(attempt.id, attempt.sendAccepted, startRetryCount);
    return 'sent';
  }

  if (!sender) throw new Error('No global sender is configured');

  if (bonusContent.unresolvedTokens.length) {
    return failForUnresolvedBonus(attempt.id, bonusContent.unresolvedTokens);
  }

  // Render once, outside the retry loop. In test mode, personalize with originalRecipient
  // (so {{userEmail}} shows the real recipient) but the email is actually sent to
  // attempt.recipientEmail (the test address).
  const emailForPersonalization = attempt.originalRecipient || attempt.recipientEmail;

  const rendered = await renderCampaignForRecipient({
    job,
    template,
    recipientId: attempt.recipientId,
    recipientType: attempt.recipientType,
    email: emailForPersonalization,
    trackingToken: attempt.trackingToken,
    baseUrl: requireEnv('APP_URL', process.env.APP_URL),
    sendStartedAt: attempt.testRequestedAt ?? job.startedAt,
    gearLinks: bonusContent.gearLinks,
    bonusDeadlines: bonusContent.deadlines,
  });

  // Rendering can introduce a bonus token that is absent from the saved campaign text.
  const unresolvedTokens = findUnresolvedBonusTokens(
    rendered.subject,
    rendered.preheader,
    rendered.html,
    rendered.text
  );
  if (unresolvedTokens.length) {
    logger.error(unresolvedBonusMessage(unresolvedTokens));
    return failForUnresolvedBonus(attempt.id, unresolvedTokens);
  }

  const finalSubject = attempt.testSubjectIndicator ? `[TEST] ${rendered.subject}` : rendered.subject;

  // Pace before the claim so a deferred attempt holds no lease. The bounded number of consumers
  // normally lets every attempt take a slot; any refusal leaves the original record for redelivery.
  await acquireSendSlot({
    key: EMAIL_PUBLISH_RATE_KEY,
    maxWaitMs: publishMaxWaitMs,
    rateShare: CAMPAIGN_RATE_SHARE,
  });

  // Written before the publish because the worker's outcome write can land before markQueued.
  const now = new Date();
  const claimed = await emailSendAttemptRepository.claimForSend(attempt.id, {
    now,
    staleBefore: new Date(now.getTime() - SEND_LEASE_MS),
    renderedSubject: finalSubject,
    renderedHtml: rendered.html,
  });
  if (!claimed) {
    const current = await emailSendAttemptRepository.findById(attempt.id);
    if (current?.status === EmailSendStatus.PROCESSING) {
      logger.info(`Attempt ${attempt.id} is being sent by another invocation; leaving it to that one`);
      return 'busy';
    }
    return 'skipped';
  }

  let lastError: string = '';
  let accepted: { at: Date; queued: boolean } | null = null;
  let sendTries = 0;

  for (let retryAttempt = 0; retryAttempt < MAX_RETRY_ATTEMPTS; retryAttempt++) {
    sendTries = retryAttempt;
    try {
      const result = await queuedMailer.sendEmail(
        attempt.recipientEmail,
        {
          subject: finalSubject,
          html: rendered.html,
          text: rendered.text,
          headers: campaignUnsubscribeHeaders(requireEnv('APP_URL', process.env.APP_URL), attempt.trackingToken),
          ...sender,
        },
        // One summary per campaign run replaces the per-recipient email-audit copy (reconcileEmailJob).
        { ref: { kind: 'emailAttempt', attemptId: attempt.id }, mirror: false, logRecipient: false }
      );
      if (!result) throw new Error('Mailer returned false');
      accepted = { at: new Date(), queued: 'queued' in result };
      break;
    } catch (error) {
      lastError = errorMessage(error);

      if (retryAttempt < MAX_RETRY_ATTEMPTS - 1) {
        logger.info(`Retry ${retryAttempt + 1}/${MAX_RETRY_ATTEMPTS} for attempt ${attempt.id}: ${lastError}`);
        await sleep(RETRY_DELAY_MS * (retryAttempt + 1)); // linear backoff
      }
    }
  }

  if (!accepted) {
    logger.error(`Failed to send attempt ${attempt.id} after ${MAX_RETRY_ATTEMPTS} attempts: ${lastError}`);
    await emailSendAttemptRepository.markSendFailed(attempt.id, {
      errorMessage: `Failed after ${MAX_RETRY_ATTEMPTS} attempts: ${lastError}`,
      retryCount: startRetryCount + MAX_RETRY_ATTEMPTS,
    });
    return 'failed';
  }

  if (sendTries > 0) {
    logger.info(`Email for attempt ${attempt.id} succeeded after ${sendTries} retries`);
  }

  try {
    await recordAccepted(attempt.id, accepted, startRetryCount + sendTries);
  } catch (error) {
    // Best effort: with the marker in place a redelivery finishes the status write without sending.
    const marked = await emailSendAttemptRepository.markSendAccepted(attempt.id, accepted).catch(() => false);
    throw new Error(
      `Status write failed after the mail was accepted (sent marker ${marked ? 'written' : 'not written'}): ` +
        errorMessage(error)
    );
  }
  return 'sent';
}

function unresolvedBonusMessage(tokens: readonly string[]): string {
  return `[EMAIL_UNRESOLVED_BONUS_TOKEN] ${tokens.join(', ')}`;
}

async function failForUnresolvedBonus(attemptId: string, tokens: readonly string[]): Promise<AttemptOutcome> {
  const failed = await emailSendAttemptRepository.failSendBeforeClaim(attemptId, {
    staleBefore: new Date(Date.now() - SEND_LEASE_MS),
    errorMessage: unresolvedBonusMessage(tokens),
  });
  if (failed) return 'failed';
  const status = (await emailSendAttemptRepository.findById(attemptId))?.status;
  return status === EmailSendStatus.PENDING || status === EmailSendStatus.PROCESSING ? 'busy' : 'skipped';
}

/** Writes the status for mail the mailer accepted, retrying the write alone. */
async function recordAccepted(
  attemptId: string,
  accepted: { at: Date; queued: boolean },
  retryCount: number
): Promise<void> {
  await withRetries(async () => {
    if (accepted.queued) {
      // The email-send worker writes SENT or FAILED (packages/server-utils/src/utils/mailer/deliveryOutcome.ts).
      await emailSendAttemptRepository.markQueued(attemptId, { sentAt: accepted.at, retryCount });
    } else {
      await emailSendAttemptRepository.recordDeliveryOutcome(attemptId, { ok: true, at: accepted.at }, { retryCount });
    }
  });
}

async function withRetries(write: () => Promise<void>): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await write();
    } catch (error) {
      if (i >= MAX_RETRY_ATTEMPTS - 1) throw error;
      await sleep(RETRY_DELAY_MS * (i + 1));
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
