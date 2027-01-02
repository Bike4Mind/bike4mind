import { IResearchTask, IResearchTaskJobs, type ClientSurface } from '@bike4mind/common';
import { sendToQueue } from './sqs';
import { sendToClient } from '../websocket/utils';
import { Resource } from 'sst';
import { Logger } from '@bike4mind/observability';

export type DeepResearchIntoQuestJob = {
  questId: string;
  sessionId: string;
  userId: string;
  topic: string;
  /** The client the research was started from; omit when unknown. */
  client?: ClientSurface;
};

/** Marks a run a person started, as opposed to one the task scheduler queued. */
export type ResearchTaskStarter = { client?: ClientSurface };

/**
 * The account a run was started with: an org id, `null` for the user's own credits, `undefined` for the
 * account stored on a scheduled task, else the user's saved payer. Every follow-up job of the run carries it, so a later selection change moves nothing.
 */
export type ResearchTaskPayer = string | null | undefined;

// Read the directly linked queue resource, not the sourceQueueUrls registry: that Linkable is linked only on
// the web function, so the research worker could not enqueue its own next step through it.
class ResearchTaskJobs implements IResearchTaskJobs {
  constructor(
    private readonly startedBy?: ResearchTaskStarter,
    private readonly billingOrganizationId?: ResearchTaskPayer
  ) {}

  private get billing(): { billingOrganizationId?: string | null } {
    return this.billingOrganizationId === undefined ? {} : { billingOrganizationId: this.billingOrganizationId };
  }

  async process(id: string, userId: string): Promise<void> {
    try {
      await sendToQueue(Resource.researchEngineQueue.url, {
        action: 'process',
        payload: {
          id,
          userId,
          ...(this.startedBy && { startedBy: this.startedBy }),
          ...this.billing,
        },
      });
      Logger.info(`[QUEUE_SUCCESS] Successfully queued research task ${id}`);
    } catch (queueError) {
      Logger.error(`[QUEUE_ERROR] Failed to queue research task ${id}`, { error: queueError });
      throw queueError;
    }
  }
  async processDiscoveredLinks(id: string, userId: string): Promise<void> {
    await sendToQueue(Resource.researchEngineQueue.url, {
      action: 'processDiscoveredLinks',
      payload: {
        id,
        userId,
        ...this.billing,
      },
    });
  }

  async downloadRelevantLinks(id: string, userId: string): Promise<void> {
    await sendToQueue(Resource.researchEngineQueue.url, {
      action: 'downloadRelevantLinks',
      payload: {
        id,
        userId,
        ...this.billing,
      },
    });
  }

  async deepResearchIntoQuest(job: DeepResearchIntoQuestJob): Promise<void> {
    await sendToQueue(Resource.researchEngineQueue.url, {
      action: 'deepResearchIntoQuest',
      payload: { ...job, ...this.billing },
    });
  }

  async sendToClient(
    researchTask: IResearchTask,
    update: { status: string; currentStep: string; progress: number }
  ): Promise<void> {
    Logger.info('SENDING TO CLIENT');
    await sendToClient(researchTask.userId, Resource.websocket.managementEndpoint, {
      action: 'research_task_status_update',
      status: update.status,
      taskId: researchTask.id,
      currentStep: update.currentStep,
      progress: update.progress,
    });
  }
}

/** Jobs that name no account (see ResearchTaskPayer). Imported by packages outside this repo. */
export const researchTaskJobs = new ResearchTaskJobs();

/** Jobs billed to `billingOrganizationId`: the account the request, or the run queuing them, was started with. */
export const researchTaskJobsBilledTo = (billingOrganizationId: ResearchTaskPayer): ResearchTaskJobs =>
  new ResearchTaskJobs(undefined, billingOrganizationId);

/** The jobs for a task started from a request; an impersonated session does not count as the user's own start. */
export const researchTaskJobsStartedFrom = (
  origin: { client?: ClientSurface; impersonated?: boolean },
  billingOrganizationId?: ResearchTaskPayer
): IResearchTaskJobs =>
  new ResearchTaskJobs(
    origin.impersonated ? undefined : { ...(origin.client && { client: origin.client }) },
    billingOrganizationId
  );
