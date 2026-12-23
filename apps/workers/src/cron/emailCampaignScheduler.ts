import { Context } from 'aws-lambda';
import { randomUUID } from 'crypto';
import { emailJobRepository, connectDB } from '@bike4mind/database';
import { EmailJobStatus } from '@bike4mind/common';
import { BadRequestError, ConflictError } from '@bike4mind/server-utils/utils/errors';
import { InternalStaffDomainsNotConfiguredError } from '@bike4mind/server-utils/email/emailRecipients';
import { Logger } from '@bike4mind/observability';
import { sendToQueue } from '@bike4mind/server-utils/utils/sqs';
import { Resource } from 'sst';
import { Config } from '@bike4mind/server-utils/utils/config';
import {
  assertBonusTokensResolvable,
  assertScheduledCampaignSendAllowed,
  type CampaignSendCheck,
} from '@bike4mind/server-utils/email/campaignSendSafeguards';

const contextToLogs = (context: Context) => ({
  requestId: context.awsRequestId ?? randomUUID(),
  functionName: context.functionName,
  functionVersion: context.functionVersion,
  stage: Resource.App.stage,
});

/**
 * The queue message for a due job, matching what POST /jobs/:id/send enqueues: a test-mode job goes
 * only to its test addresses with the [TEST] subject, exactly like a manual test send.
 */
// `staffOnly`: the fire-time check found the audience internal-only, so the orchestrator refuses any other.
export function scheduledJobPayload(
  job: { id: string; isTestMode?: boolean; testEmailAddresses?: string[] },
  staffOnly: boolean
) {
  if (!job.isTestMode) return { jobId: job.id, triggeredBy: 'scheduler', staffOnly };
  return {
    jobId: job.id,
    testMode: true,
    testRecipients: [...new Set(job.testEmailAddresses ?? [])],
    testSubjectIndicator: true,
    triggeredBy: 'scheduler',
    staffOnly,
  };
}

/**
 * Cron handler that processes scheduled email campaigns.
 * Runs every 5 minutes to check for campaigns that are due to be sent.
 */
export async function handler(event: never, context: Context) {
  const logger = new Logger().withMetadata(contextToLogs(context));

  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage), logger);

  logger.info('Checking for scheduled email campaigns');

  const dueJobs = await emailJobRepository.findDueScheduledJobs();

  if (dueJobs.length === 0) {
    logger.info('No scheduled campaigns due');
    return;
  }

  logger.info(`Found ${dueJobs.length} scheduled campaigns due for processing`);

  for (const job of dueJobs) {
    let sendCheck: CampaignSendCheck;
    try {
      sendCheck = await assertScheduledCampaignSendAllowed(job);
      // A bonus can be removed or renamed, or the subject edited, after the schedule route checked this.
      await assertBonusTokensResolvable(job);
      logger.info(`Scheduled campaign ${job.id} passed the send checks`, {
        recipientCount: sendCheck.recipientCount,
        confirmedRecipientCount: job.confirmedRecipientCount ?? null,
        internalOnly: sendCheck.internalOnly,
      });
    } catch (error) {
      const refused =
        error instanceof BadRequestError ||
        error instanceof ConflictError ||
        error instanceof InternalStaffDomainsNotConfiguredError;
      if (!refused) {
        logger.error(
          `Send checks errored for scheduled campaign ${job.id}; leaving it scheduled for the next run:`,
          error
        );
        continue;
      }
      logger.error(`Scheduled campaign ${job.id} refused by the send checks; marking it failed:`, error);
      try {
        await emailJobRepository.transitionStatus(
          job.id,
          EmailJobStatus.SCHEDULED,
          EmailJobStatus.FAILED,
          job.updatedAt
        );
      } catch (updateError) {
        logger.error(`Failed to mark scheduled campaign ${job.id} failed:`, updateError);
      }
      continue;
    }

    // Claim only if unchanged since the read, so a concurrent cancel or edit is never overwritten.
    let claimed;
    try {
      claimed = await emailJobRepository.claimScheduledForQueue(job.id, job.updatedAt);
    } catch (error) {
      logger.error(`Failed to claim scheduled campaign ${job.id}:`, error);
      continue;
    }
    if (!claimed) {
      logger.info(`Scheduled campaign ${job.id} changed since it was checked; skipping`);
      continue;
    }

    try {
      await sendToQueue(Resource.emailJobQueue.url, scheduledJobPayload(job, sendCheck.internalOnly));

      logger.info(`Queued scheduled campaign: ${job.name} (${job.id})`);
    } catch (error) {
      logger.error(`Failed to queue scheduled campaign ${job.id}; returning it to scheduled:`, error);
      try {
        await emailJobRepository.transitionStatus(job.id, EmailJobStatus.QUEUED, EmailJobStatus.SCHEDULED);
      } catch (updateError) {
        logger.error(`Failed to return scheduled campaign ${job.id} to scheduled:`, updateError);
      }
    }
  }

  logger.info(`Finished processing ${dueJobs.length} scheduled campaigns`);
}
