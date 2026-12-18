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
import { assertScheduledCampaignSendAllowed } from '@bike4mind/server-utils/email/campaignSendSafeguards';

const contextToLogs = (context: Context) => ({
  requestId: context.awsRequestId ?? randomUUID(),
  functionName: context.functionName,
  functionVersion: context.functionVersion,
  stage: Resource.App.stage,
});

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

  for (const due of dueJobs) {
    // Claim first so a concurrent cancel cannot be overwritten; QUEUED is audience-locked, so the
    // checks below run against the audience that will actually be sent.
    let job;
    try {
      job = await emailJobRepository.claimScheduledForQueue(due.id);
    } catch (error) {
      logger.error(`Failed to claim scheduled campaign ${due.id}:`, error);
      continue;
    }
    if (!job) {
      logger.info(`Scheduled campaign ${due.id} is no longer scheduled; skipping`);
      continue;
    }

    try {
      const sendCheck = await assertScheduledCampaignSendAllowed(job);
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
      const next = refused ? EmailJobStatus.FAILED : EmailJobStatus.SCHEDULED;
      logger.error(
        refused
          ? `Scheduled campaign ${job.id} refused by the send checks; marking it failed:`
          : `Send checks errored for scheduled campaign ${job.id}; returning it to scheduled for the next run:`,
        error
      );
      try {
        await emailJobRepository.transitionStatus(job.id, EmailJobStatus.QUEUED, next);
      } catch (updateError) {
        logger.error(`Failed to move scheduled campaign ${job.id} to ${next}:`, updateError);
      }
      continue;
    }

    try {
      await sendToQueue(Resource.emailJobQueue.url, {
        jobId: job.id,
      });

      logger.info(`Queued scheduled campaign: ${job.name} (${job.id})`);
    } catch (error) {
      logger.error(`Failed to queue scheduled campaign ${job.id}:`, error);
      // Don't throw - let other jobs continue processing
    }
  }

  logger.info(`Finished processing ${dueJobs.length} scheduled campaigns`);
}
