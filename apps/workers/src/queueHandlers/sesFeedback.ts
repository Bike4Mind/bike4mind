import { emailPreferencesRepository, emailSendAttemptRepository } from '@bike4mind/database';
import { EmailSendStatus, type EmailSendFeedback } from '@bike4mind/common';
import { dispatchWithLogger } from '@bike4mind/server-utils/queueHandlers/utils';
import { reconcileEmailJob } from '@bike4mind/server-utils/email/reconcileEmailJob';
import type { SQSBatchResponse } from 'aws-lambda';
import { z } from 'zod';

/**
 * Consumes SES bounce and complaint events (SES configuration set -> EventBridge -> sesFeedbackQueue,
 * see infra/sesFeedback.ts). A permanent bounce or any complaint stops all campaign mail to the address
 * (EmailPreferences suppress) and marks the campaign attempt sent as that message BOUNCED or
 * COMPLAINED; a transient or undetermined bounce is only recorded on the attempt. Every write is
 * idempotent, so a redelivered event changes nothing. Recipient addresses are never logged.
 */

const SesRecipient = z.object({ emailAddress: z.string().min(1) });

const SesFeedbackEvent = z.object({
  // Event publishing names it eventType; identity notifications name it notificationType.
  eventType: z.string().optional(),
  notificationType: z.string().optional(),
  mail: z.object({ messageId: z.string().min(1) }),
  bounce: z
    .object({
      bounceType: z.string(),
      bounceSubType: z.string().optional(),
      bouncedRecipients: z.array(SesRecipient),
      feedbackId: z.string().min(1),
      timestamp: z.string().optional(),
    })
    .optional(),
  complaint: z
    .object({
      complainedRecipients: z.array(SesRecipient),
      complaintFeedbackType: z.string().optional(),
      feedbackId: z.string().min(1),
      timestamp: z.string().optional(),
    })
    .optional(),
});

// The EventBridge rule delivers the whole event; the SES event is its detail. A bare SES event is
// read too, for a hand-replayed record.
const EventBridgeEnvelope = z.object({ source: z.literal('aws.ses'), detail: z.unknown() });

export type SesFeedbackOutcome =
  | { result: 'malformed' }
  | { result: 'ignored'; eventType: string }
  | {
      result: 'recorded';
      kind: 'bounce' | 'complaint';
      suppressed: number;
      attempt: 'updated' | 'already-recorded' | 'not-matched';
    };

type FeedbackLogger = { info: (msg: string) => void; warn: (msg: string) => void };

function parseEvent(body: string): z.infer<typeof SesFeedbackEvent> | null {
  try {
    const json: unknown = JSON.parse(body);
    const envelope = EventBridgeEnvelope.safeParse(json);
    const event = SesFeedbackEvent.safeParse(envelope.success ? envelope.data.detail : json);
    return event.success ? event.data : null;
  } catch {
    return null;
  }
}

function timestampOr(now: Date, timestamp?: string): Date {
  const parsed = timestamp ? new Date(timestamp) : undefined;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : now;
}

/** Handles one SQS record body. Throws only on a storage failure, so SQS retries the record. */
export async function processSesFeedback(
  body: string,
  logger: FeedbackLogger,
  now: Date = new Date()
): Promise<SesFeedbackOutcome> {
  const event = parseEvent(body);
  if (!event) {
    logger.warn('Dropped an SES feedback record that is not a bounce or complaint event');
    return { result: 'malformed' };
  }

  const eventType = event.eventType ?? event.notificationType ?? 'unknown';
  const messageId = event.mail.messageId;
  let kind: 'bounce' | 'complaint';
  let recipients: string[];
  let feedback: EmailSendFeedback;
  let status: EmailSendStatus.BOUNCED | EmailSendStatus.COMPLAINED | undefined;

  if (eventType === 'Bounce' && event.bounce) {
    const { bounce } = event;
    kind = 'bounce';
    feedback = {
      kind,
      type: bounce.bounceType,
      subType: bounce.bounceSubType,
      feedbackId: bounce.feedbackId,
      at: timestampOr(now, bounce.timestamp),
    };
    // Transient and Undetermined bounces may clear up, so only a Permanent one suppresses.
    const permanent = bounce.bounceType === 'Permanent';
    recipients = permanent ? bounce.bouncedRecipients.map(r => r.emailAddress) : [];
    status = permanent ? EmailSendStatus.BOUNCED : undefined;
  } else if (eventType === 'Complaint' && event.complaint) {
    const { complaint } = event;
    kind = 'complaint';
    feedback = {
      kind,
      type: complaint.complaintFeedbackType,
      feedbackId: complaint.feedbackId,
      at: timestampOr(now, complaint.timestamp),
    };
    recipients = complaint.complainedRecipients.map(r => r.emailAddress);
    status = EmailSendStatus.COMPLAINED;
  } else {
    logger.info(`Ignored SES ${eventType} event for message ${messageId}`);
    return { result: 'ignored', eventType };
  }

  // Suppression is by address, so it applies even when the mail was not a campaign send (no attempt).
  for (const email of recipients) {
    await emailPreferencesRepository.suppress(email, kind, feedback.at);
  }

  const recorded = await emailSendAttemptRepository.recordFeedback(messageId, feedback, status);
  // Also on a redelivery (applied: false): if the recount failed after the status write, SQS retries
  // the record and this is the only place the job's totals get corrected. A recount is idempotent.
  if (recorded && status) await reconcileEmailJob(recorded.jobId);
  const attempt = !recorded ? 'not-matched' : recorded.applied ? 'updated' : 'already-recorded';

  logger.info(
    `SES ${kind} (${feedback.type ?? 'unspecified'}) for message ${messageId}: ` +
      `${recipients.length} address(es) suppressed, attempt ${attempt}`
  );
  return { result: 'recorded', kind, suppressed: recipients.length, attempt };
}

export const dispatch = dispatchWithLogger<SQSBatchResponse>(async (event, _context, logger) => {
  logger.updateMetadata({ handler: 'sesFeedback' });
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
  for (const record of event.Records) {
    try {
      await processSesFeedback(record.body, logger);
    } catch (error) {
      logger.error('Failed to record SES feedback; SQS will retry the record', error);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
});
