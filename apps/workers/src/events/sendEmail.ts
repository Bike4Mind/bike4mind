import type { EventBridgeEvent } from 'aws-lambda';
import { connectDB } from '@bike4mind/database';
import { withEventContext } from '@workers/utils/eventContext';
import { Config } from '@bike4mind/server-utils/utils/config';
import { EmailEvents } from '@bike4mind/server-utils/utils/eventBus';
import mailer from '@bike4mind/server-utils/utils/mailer/index';
import { getMailBody, type StoredMailBody } from '@bike4mind/server-utils/utils/mailer/mailBodyStore';
import { recordEmailDeliveryOutcome } from '@bike4mind/server-utils/utils/mailer/deliveryOutcome';
import { findMailSinkDomain, parseMailSinkDomains } from '@bike4mind/server-utils/utils/mailer/sinkDomains';
import {
  classifyMailSendError,
  MAIL_SEND_FINAL_FAILURE_LOG,
  MAIL_SEND_RETRY_LOG,
} from '@bike4mind/server-utils/utils/mailer/sendFailure';
import {
  acquireSendSlot,
  EMAIL_SEND_RATE_KEY,
  SendRateDeferredError,
} from '@bike4mind/server-utils/utils/mailer/sendRateLimiter';
import {
  isMailTestRequest,
  type LiveTestEmailResult,
  type MailTestRequest,
} from '@bike4mind/server-utils/utils/mailer/testEmail';

// Under the function's 20s default timeout, leaving room for the body read and the send itself.
const SEND_SLOT_MAX_WAIT_MS = 8_000;
const SEND_SLOT_RETRY_MS = 4_000;
// Campaign mail only takes a slot at most this far out and keeps asking for up to the retry window,
// so the send-key backlog ahead of a sign-in code never holds more than ~1s of campaign mail.
export const CAMPAIGN_SEND_SLOT_HORIZON_MS = 1_000;
const CAMPAIGN_SEND_SLOT_RETRY_MS = 12_000;

/**
 * Thrown so Lambda retries the async invoke (twice, then emailEventsDLQ, whose alarm pages). Its message
 * stays clear of MAIL_SEND_FINAL_FAILURE_LOG, because the runtime and withEventContext log it too.
 */
export class MailSendRetryableError extends Error {
  constructor(kind: string) {
    super(`Mail transport refused the send (${kind}); retrying`);
    this.name = 'MailSendRetryableError';
  }
}

const sinkDomainFor = (to: string) => findMailSinkDomain(to, parseMailSinkDomains(process.env.MAIL_SINK_DOMAINS));

// S3 answers both a missing key and a missing grant with 403 here, so the message names both causes.
export class MailBodyMissingError extends Error {
  constructor(key: string, s3Error: string) {
    super(
      `mail body ${key} could not be read (S3 ${s3Error}): it has expired (the bucket lifecycle removes it 1-3 days ` +
        'after queueing, so a later DLQ redrive cannot be delivered), or MAIL_BODY_BUCKET names the wrong bucket, ' +
        'or this worker lacks GetObject on the queued-mail/ prefix'
    );
    this.name = 'MailBodyMissingError';
  }
}

async function readOffloadedBody(key: string): Promise<StoredMailBody> {
  try {
    return await getMailBody(key);
  } catch (error) {
    const name = error instanceof Error ? error.name : undefined;
    const status = (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata?.httpStatusCode;
    // The worker holds GetObject without ListBucket (infra/mailBodyOffload.ts), so S3 answers a missing key with 403.
    if (name === 'NoSuchKey' || name === 'AccessDenied' || status === 404 || status === 403) {
      throw new MailBodyMissingError(key, name ?? String(status));
    }
    throw error;
  }
}

const deliver = withEventContext(async (event, logger) => {
  const { to, subject, body, bodyRef, text, headers, from, replyTo, attachments, category, mirror, logRecipient, ref } =
    EmailEvents.Send.schema.parse(event.properties);
  // Mail published with logRecipient: false keeps its address out of this worker's logs too.
  const loggedTo = logRecipient === false ? '[redacted]' : to;

  logger.updateMetadata({
    to: loggedTo,
    subject,
    attachmentCount: attachments?.length || 0,
  });

  const sinkDomain = sinkDomainFor(to);
  if (sinkDomain) {
    logger.info('Email skipped: recipient is on a sink domain', { to: loggedTo, subject, sinkDomain });
    if (ref)
      await recordEmailDeliveryOutcome(
        ref,
        { ok: false, error: 'Recipient domain is not delivered on this stage' },
        { requirePersistence: true }
      );
    return;
  }
  let content: { html?: string; text?: string };
  try {
    content = bodyRef ? await readOffloadedBody(bodyRef.key) : { html: body, text };
  } catch (error) {
    // Record before rethrowing, or the attempt stays queued; a retry that later sends overwrites this.
    if (ref) await recordEmailDeliveryOutcome(ref, { ok: false, error: 'The queued message body could not be read' });
    throw error;
  }
  if (content.html === undefined) throw new Error('email.send event carries neither a body nor a bodyRef');

  const emailData: {
    subject: string;
    html: string;
    text?: string;
    headers?: typeof headers;
    from?: string;
    replyTo?: string;
    attachments?: {
      filename: string;
      content: Buffer;
      contentType: string;
    }[];
  } = {
    subject,
    html: content.html,
  };
  if (content.text !== undefined) emailData.text = content.text;
  if (headers) emailData.headers = headers;
  if (from !== undefined) emailData.from = from;
  if (replyTo !== undefined) emailData.replyTo = replyTo;

  // If attachments are provided, convert base64 strings back to buffers
  if (attachments && attachments.length > 0) {
    emailData.attachments = attachments.map(att => ({
      filename: att.filename,
      content: Buffer.from(att.content, 'base64'),
      contentType: att.contentType,
    }));
  }

  // A campaign attempt still deferred after its retry window is failed rather than left queued, which
  // reconciliation counts as sent; other deferrals throw so the event retries.
  let waitedMs: number;
  try {
    waitedMs = await acquireSendSlot(
      ref?.kind === 'emailAttempt'
        ? {
            key: EMAIL_SEND_RATE_KEY,
            maxWaitMs: CAMPAIGN_SEND_SLOT_HORIZON_MS,
            retryForMs: CAMPAIGN_SEND_SLOT_RETRY_MS,
          }
        : { key: EMAIL_SEND_RATE_KEY, maxWaitMs: SEND_SLOT_MAX_WAIT_MS, retryForMs: SEND_SLOT_RETRY_MS }
    );
  } catch (error) {
    if (!(error instanceof SendRateDeferredError)) throw error;
    logger.error('Email send deferred by the send-rate cap', { to: loggedTo, subject, kind: ref?.kind });
    if (ref?.kind !== 'emailAttempt') throw error;
    await recordEmailDeliveryOutcome(
      ref,
      { ok: false, error: 'Deferred by the send-rate cap; not sent' },
      { requirePersistence: true }
    );
    return;
  }
  if (waitedMs > 0) logger.info('Email send paced by the send-rate cap', { waitedMs });

  // The transport picks the SES configuration set for the category (packages/server-utils/src/utils/mailer).
  const outcome = await mailer.trySendEmail(to, emailData, { category, mirror, logRecipient });

  if (!outcome.ok) {
    const failure = classifyMailSendError(outcome.error);
    const error = describeError(outcome.error);
    if (failure !== 'permanent') {
      // Recorded so mail that runs out of retries ends FAILED; a retry that sends overwrites it.
      if (ref)
        await recordEmailDeliveryOutcome(ref, { ok: false, error: 'The mail transport did not accept the message' });
      logger.warn(MAIL_SEND_RETRY_LOG, { to: loggedTo, subject, failure, error });
      throw new MailSendRetryableError(failure);
    }
    // Not thrown: a retry would be refused the same way. Recorded before the log, so a failed write retries
    // the event without a second final-failure line, the one line infra/mailAlarms.ts counts.
    if (ref)
      await recordEmailDeliveryOutcome(
        ref,
        { ok: false, error: 'The mail transport did not accept the message' },
        { requirePersistence: true }
      );
    logger.error(MAIL_SEND_FINAL_FAILURE_LOG, { to: loggedTo, subject, transport: mailer.transport.describe(), error });
    return;
  }
  const result = outcome.result;
  logger.info('Email delivered successfully', { to: loggedTo, subject, messageId: result.messageId });
  // The message id is what SES bounce and complaint events are matched back by (queueHandlers/sesFeedback.ts).
  if (ref)
    await recordEmailDeliveryOutcome(ref, { ok: true, at: new Date(), messageId: result.messageId || undefined });
});

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.name && error.name !== 'Error' ? `${error.name}: ${error.message}` : error.message;
}

/** The System Health test email: sent by the transport this worker delivers with, result returned to the caller. */
async function runMailTest({ mailTest: { to } }: MailTestRequest): Promise<LiveTestEmailResult> {
  const transport = mailer.transport.kind;
  const sinkDomain = sinkDomainFor(to);
  if (sinkDomain) {
    return { success: false, error: `Mail to ${sinkDomain} is not delivered on this stage.`, transport };
  }
  // A direct invoke skips withEventContext, and the sender is read from the mailFrom admin setting.
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE));
  try {
    await acquireSendSlot({ key: EMAIL_SEND_RATE_KEY, maxWaitMs: SEND_SLOT_MAX_WAIT_MS });
  } catch (error) {
    if (!(error instanceof SendRateDeferredError)) throw error;
    return { success: false, error: 'Mail is sending at the configured rate cap; try again shortly.', transport };
  }
  return { ...(await mailer.sendTestEmail(to)), transport };
}

/**
 * Consumes email.send events. A direct invoke carrying a MailTestRequest (sendLiveTestEmail in
 * packages/server-utils/src/utils/mailer/testEmail.ts) runs the test send instead.
 */
export const handler = async (
  event: EventBridgeEvent<string, unknown> | MailTestRequest
): Promise<LiveTestEmailResult | void> => (isMailTestRequest(event) ? runMailTest(event) : deliver(event));
