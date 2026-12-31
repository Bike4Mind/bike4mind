import { z } from 'zod';
import { dataLakeService, meterCompletionBackend, researchTaskService } from '@bike4mind/services';
import {
  adminSettingsRepository,
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  lakeFollowRepository,
  organizationRepository,
  researchTaskRepository,
  researchDataRepository,
  scopedSettingsRepository,
  withTransaction,
  apiKeyRepository,
  userRepository,
  questRepository,
} from '@bike4mind/database';
import { IAdminSettingsRepository } from '@bike4mind/common';
import { User } from '@bike4mind/database';
import { fabFileRepository } from '@bike4mind/database';
import { getFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
// Interop-safe constructor (not the raw default import) - see firecrawlApp.ts in services
import { createFirecrawlApp } from '@bike4mind/services/llm/tools/implementation/webfetch';
import { getFirecrawlConfig } from '@bike4mind/auth/apiKeyService';
import { scrapeWithRetry } from '@bike4mind/services/llm/tools/implementation/webfetch/scrapeWithRetry';
import { taskScheduleRepository } from '@bike4mind/database';
import { ResearchTaskStatus } from '@bike4mind/common';
import { fileTagRepository } from '@bike4mind/database';
import { dispatchWithLogger } from '@bike4mind/server-utils/queueHandlers/utils';
import { Logger } from '@bike4mind/observability';
import { recordFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import {
  researchTaskJobsBilledTo,
  type DeepResearchIntoQuestJob,
  type ResearchTaskPayer,
  type ResearchTaskStarter,
} from '@bike4mind/server-utils/utils/researchTasks';
import { OperationsModelService } from '@bike4mind/server-utils/services/operationsModelService';
import { assertOwnerCanAfford, createCompletionMeter } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
import {
  CLIENT_SURFACES,
  isTerminalCreditRefusal,
  ResearchTaskExecutionType,
  resolveScheduledWorkPayer,
  type IUserDocument,
} from '@bike4mind/common';
import { isAiAccessRefusal } from '@bike4mind/services/userService/accountState';
import { lakeSpaceMembership } from '@bike4mind/server-utils/dataLakes/lakeSpaceMembership';

/**
 * The operations text model with every completion reserved and settled against the account the
 * task was started with, or the owner's saved payer when none was recorded. Scraping (Firecrawl) has no
 * per-call price and is not billed, so an out-of-credits owner is refused before anything is scraped.
 */
async function meteredOperationsLlm(user: IUserDocument, logger: Logger, payer?: ResearchTaskPayer) {
  await assertOwnerCanAfford(user, payer);
  const { modelId, llm, modelInfo } = await OperationsModelService.getOperationsTextModel({ endUserId: user.id });
  if (!llm) {
    throw new Error('No LLM found');
  }
  llm.currentModel = modelId;
  return meterCompletionBackend(
    llm,
    createCompletionMeter(user, logger, 'research tasks', { systemModel: true, organizationId: payer }),
    modelInfo
  );
}

const researchEngineQueuePayload = z.union([
  z.object({
    action: z.enum(['process', 'processDiscoveredLinks', 'downloadRelevantLinks']),
    payload: z.object({
      id: z.string(),
      userId: z.string(),
      // Absent on a run the task scheduler queued.
      startedBy: z.object({ client: z.enum(CLIENT_SURFACES).optional() }).optional(),
      // The account selected when a person started the run; absent on a scheduled run, see runPayer.
      billingOrganizationId: z.string().nullable().optional(),
    }),
  }),
  z.object({
    action: z.literal('deepResearchIntoQuest'),
    payload: z.object({
      questId: z.string(),
      sessionId: z.string(),
      userId: z.string(),
      topic: z.string().min(1).max(2000),
      client: z.enum(CLIENT_SURFACES).optional(),
      billingOrganizationId: z.string().nullable().optional(),
    }),
  }),
]);

/**
 * This is the main queue handler for the research engine.
 * It dispatches the appropriate action based on the event.
 */
export const dispatch = dispatchWithLogger(async (event, context, logger) => {
  const body = researchEngineQueuePayload.parse(JSON.parse(event.Records[0].body));

  logger.info('Dispatching action', { action: body.action, payload: { ...body.payload, topic: undefined } });

  switch (body.action) {
    case 'process':
      await process(body.payload, logger);
      break;
    case 'processDiscoveredLinks':
      await processDiscoveredLinks(body.payload, logger);
      break;
    case 'downloadRelevantLinks':
      await downloadRelevantLinks(body.payload, logger);
      break;
    case 'deepResearchIntoQuest':
      await deepResearchIntoQuestJob(
        body.payload,
        Number(event.Records[0].attributes?.ApproximateReceiveCount ?? 1),
        logger
      );
      break;
  }
});

type ResearchTaskJobPayload = { id: string; userId: string; billingOrganizationId?: ResearchTaskPayer };

/**
 * Who pays for a run: the account a person started it with, else the one stored on the scheduled task. The
 * task's owner must still be in the organizations it was set up with; it never moves to another account.
 */
async function runPayer(
  user: IUserDocument,
  researchTaskId: string,
  startedWith: ResearchTaskPayer
): Promise<ResearchTaskPayer> {
  if (startedWith !== undefined) return startedWith;
  const task = await researchTaskRepository.findById(researchTaskId);
  if (!task || task.executionType === ResearchTaskExecutionType.ON_DEMAND) return undefined;
  const payer = resolveScheduledWorkPayer(
    { payerOrganizationId: task.payerOrganizationId, workingOrganizationId: task.organizationId },
    user,
    await organizationRepository.findMembershipOrgIds(user.id)
  );
  if (payer.status === 'owner_left') {
    throw new Error(
      'This task did not run: you are no longer a member of the organization it was set up with. Retry it to use the account you have selected.'
    );
  }
  return payer.organizationId;
}

const process = async (parameters: ResearchTaskJobPayload & { startedBy?: ResearchTaskStarter }, logger: Logger) => {
  const { id: researchTaskId, userId, startedBy, billingOrganizationId } = parameters;

  logger.updateMetadata({ handler: 'researchEngineQueue', userId, researchTaskId });
  logger.log('====================================');
  logger.log(`Started research task queue handler for researchTaskId: ${researchTaskId}`);
  logger.log('====================================');

  try {
    try {
      const user = await User.findById(userId);

      if (!user) {
        throw new Error('User not found');
      }
      const payer = await runPayer(user as IUserDocument, researchTaskId, billingOrganizationId);
      const llm = await meteredOperationsLlm(user as IUserDocument, logger, payer);

      const { completedDeepResearch } = await researchTaskService.process(
        user as any,
        { id: researchTaskId },
        {
          db: {
            fileTags: fileTagRepository,
            transaction: withTransaction,
            researchTasks: researchTaskRepository,
            users: userRepository,
            researchDatas: researchDataRepository,
            fabFiles: fabFileRepository,
            adminSettings: adminSettingsRepository,
            scopedSettings: scopedSettingsRepository,
            taskSchedules: taskScheduleRepository,
            apiKeys: apiKeyRepository,
            dataLakes: dataLakeRepository,
            dataLakeAccessGrants: dataLakeAccessGrantRepository,
            spaceMembership: lakeSpaceMembership,
            organizations: organizationRepository,
            lakeFollows: lakeFollowRepository,
          },
          llm,
          scraper: {
            fetch: async (url: string) => {
              // Resolve Firecrawl from admin settings + self-host env (key or self-hosted URL).
              const app = createFirecrawlApp(
                await getFirecrawlConfig({ db: { adminSettings: adminSettingsRepository, apiKeys: apiKeyRepository } })
              );
              if (!app) {
                throw new Error('Scraping API key not set');
              }

              logger.info(`Scraping URL: ${url}`);
              return scrapeWithRetry(app, url, logger);
            },
          },
          storage: {
            generateSignedUrl: (filepath: string, expireInSeconds: number, type = 'get') =>
              getFilesStorage().getSignedUrl(filepath, type, {
                expiresIn: expireInSeconds,
              }),
            upload: async (destination, input, options) => {
              logger.log(`Uploading content to ${destination}`);
              logger.log(`Content length: ${Buffer.byteLength(input as string, 'utf8')} bytes`);
              await getFilesStorage().upload(input, destination, {
                ContentType: options?.ContentType || 'text/plain',
                ContentLength: options?.ContentLength || Buffer.byteLength(input as string, 'utf8'),
              });
              logger.log('Content uploaded successfully');
              return destination;
            },
          },
          logger,
          jobs: {
            researchTasks: researchTaskJobsBilledTo(payer),
          },
        }
      );
      if (completedDeepResearch && startedBy) {
        await recordFeatureUsed({ ...startedBy, feature: 'deep_research', userId }, logger);
      }
    } catch (processingError) {
      const err = processingError as Record<string, unknown>;
      logger.error(`Failed to process research task ${researchTaskId}`, {
        errorName: err?.name ?? 'Unknown',
        errorMessage: err?.message ?? 'No message',
        statusCode: err?.statusCode ?? err?.status ?? 'No status code',
        stack: err?.stack ?? 'No stack',
        ...(err?.response
          ? {
              responseStatus: (err.response as Record<string, unknown>).status,
              responseData: (err.response as Record<string, unknown>).data,
            }
          : {}),
        ...(err?.code ? { errorCode: err.code } : {}),
        ...(err?.details ? { errorDetails: err.details } : {}),
      });

      // Reset task status to FAILED to prevent it from getting stuck in PROCESSING
      try {
        const researchTask = await researchTaskRepository.findById(researchTaskId);
        if (researchTask) {
          researchTask.status = ResearchTaskStatus.FAILED;
          researchTask.statusFailedMessage = (processingError as Error).message || 'Processing failed in queue handler';
          researchTask.statusFailedAt = new Date();
          await researchTaskRepository.update({
            id: researchTask.id,
            status: researchTask.status,
            statusFailedMessage: researchTask.statusFailedMessage,
            statusFailedAt: researchTask.statusFailedAt,
          });
          logger.log(`Task ${researchTaskId} status reset to FAILED`);
        }
      } catch (updateError) {
        logger.error('Failed to reset task status', { error: updateError });
      }

      throw processingError; // Re-throw for higher-level error handling
    }
  } catch (e) {
    logger.warn('Error processing research task', { error: e });
  }

  logger.log('====================================');
  logger.log('Completed research task queue handler');
  logger.log('====================================');
};

const processDiscoveredLinks = async (parameters: ResearchTaskJobPayload, logger: Logger) => {
  const { id: researchTaskId, userId, billingOrganizationId } = parameters;

  logger.updateMetadata({ handler: 'researchEngineQueue', userId, researchTaskId });
  logger.log('====================================');
  logger.log(`Started processDiscoveredLinks queue handler for researchTaskId: ${researchTaskId}`);
  logger.log('====================================');

  const user = await User.findById(userId);
  if (!user) throw new Error('User not found');

  try {
    const llm = await meteredOperationsLlm(user as IUserDocument, logger, billingOrganizationId);
    await researchTaskService.processDiscoveredLinks(
      {
        id: researchTaskId,
      },
      {
        db: {
          fabFiles: fabFileRepository,
          researchDatas: researchDataRepository,
          researchTasks: researchTaskRepository,
          withTransaction,
        },
        logger,
        jobs: {
          researchTasks: researchTaskJobsBilledTo(billingOrganizationId),
        },
        llm,
        storage: { download: path => getFilesStorage().download(path) },
      }
    );
  } catch (err) {
    // A credit or AI-access refusal is not transient: fail the task instead of letting SQS redeliver it.
    if (!isTerminalCreditRefusal(err) && !isAiAccessRefusal(err)) throw err;
    await researchTaskRepository.update({
      id: researchTaskId,
      status: ResearchTaskStatus.FAILED,
      statusFailedMessage: (err as Error).message,
      statusFailedAt: new Date(),
    });
    logger.warn(`Research task ${researchTaskId} failed: ${(err as Error).message}`);
    return;
  }

  logger.log('====================================');
  logger.log('Completed processDiscoveredLinks queue handler');
  logger.log('====================================');
};

const downloadRelevantLinks = async (parameters: ResearchTaskJobPayload, logger: Logger) => {
  const { id: researchTaskId, userId, billingOrganizationId } = parameters;

  logger.updateMetadata({ handler: 'researchEngineQueue', researchTaskId, userId });
  logger.log('====================================');
  logger.log(`Started downloadRelevantLinks queue handler for researchTaskId: ${researchTaskId}`);
  logger.log('====================================');

  await researchTaskService.downloadRelevantLinks(
    {
      id: researchTaskId,
    },
    {
      db: {
        researchTasks: researchTaskRepository,
        fabFiles: fabFileRepository,
        researchDatas: researchDataRepository,
        adminSettings: adminSettingsRepository as unknown as IAdminSettingsRepository,
        scopedSettings: scopedSettingsRepository,
        users: userRepository,
        organizations: organizationRepository,
        fileTags: fileTagRepository,
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
      },
      logger,
      storage: {
        generateSignedUrl: (filepath: string, expireInSeconds: number, type = 'get') =>
          getFilesStorage().getSignedUrl(filepath, type, {
            expiresIn: expireInSeconds,
          }),
        upload: async (filepath, content, option) => {
          logger.log(`Uploading content to ${filepath}`);
          logger.log(`Content length: ${Buffer.byteLength(content, 'utf8')} bytes`);
          await getFilesStorage().upload(content, filepath, {
            ContentType: option?.ContentType || 'text/plain',
            ContentLength: option?.ContentLength || Buffer.byteLength(content, 'utf8'),
          });
          logger.log('Content uploaded successfully');
          return filepath;
        },
      },
      jobs: {
        researchTasks: researchTaskJobsBilledTo(billingOrganizationId),
      },
    }
  );

  logger.log('====================================');
  logger.log('Completed downloadRelevantLinks queue handler!');
  logger.log('====================================');
};

const deepResearchIntoQuestJob = async (
  job: DeepResearchIntoQuestJob & { billingOrganizationId?: ResearchTaskPayer },
  receiveCount: number,
  logger: Logger
) => {
  logger.updateMetadata({ handler: 'researchEngineQueue', action: 'deepResearchIntoQuest', questId: job.questId });
  const settleFailed = (reply: string) =>
    questRepository.settleIfUnfinished(job.questId, { status: 'done', type: 'error', reply, replies: [reply] });

  // A redelivery means the first run died mid-way (timeout or crash); rerunning would bill the research twice.
  if (receiveCount > 1) {
    logger.warn('deepResearchIntoQuest: redelivered, settling as failed', { receiveCount });
    await settleFailed(researchTaskService.DEEP_RESEARCH_FAILED_REPLY);
    return;
  }

  const user = await User.findById(job.userId);
  if (!user) throw new Error('User not found');

  let llm;
  try {
    llm = await meteredOperationsLlm(user as IUserDocument, logger, job.billingOrganizationId);
  } catch (err) {
    if (!isTerminalCreditRefusal(err) && !isAiAccessRefusal(err)) throw err;
    await settleFailed(err instanceof Error ? err.message : 'Not enough credits');
    return;
  }

  const db = {
    adminSettings: adminSettingsRepository,
    scopedSettings: scopedSettingsRepository,
    apiKeys: apiKeyRepository,
    users: userRepository,
    dataLakes: dataLakeRepository,
    dataLakeAccessGrants: dataLakeAccessGrantRepository,
    spaceMembership: lakeSpaceMembership,
    organizations: organizationRepository,
  };
  const noStorage = { upload: async () => '', getSignedUrl: async () => '', getPublicUrl: () => '' };
  const completed = await researchTaskService.deepResearchIntoQuest(
    { questId: job.questId, topic: job.topic },
    {
      quests: questRepository as never,
      toolContext: {
        userId: job.userId,
        user: user as IUserDocument,
        // Runs off the research queue, after the request that created the quest.
        authOrigin: 'internal',
        db: db as never,
        storage: noStorage,
        imageGenerateStorage: noStorage,
        logger,
        sessionId: job.sessionId,
        questId: job.questId,
        followedLakeIds: await dataLakeService.resolveFollowedLakeIds(
          { adminSettings: adminSettingsRepository, lakeFollows: lakeFollowRepository },
          job.userId
        ),
      } as never,
      llm: llm as never,
      logger,
    }
  );
  if (completed) {
    await recordFeatureUsed(
      { feature: 'deep_research', userId: job.userId, ...(job.client && { client: job.client }) },
      logger
    );
  }
};
