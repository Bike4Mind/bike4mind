import { NotFoundError } from '@bike4mind/common';
import { secureParameters, UnprocessableEntityError } from '@bike4mind/utils';
import {
  IResearchTaskRepository,
  ResearchTaskStatus,
  ResearchTaskType,
  IResearchTask,
  IResearchTaskScrape,
} from '@bike4mind/common';
import { z } from 'zod';
import { IUserDocument, ResearchTaskExecutionType, type ScheduledWorkAccounts } from '@bike4mind/common';

const updateResearchTaskSchema = z.object({
  id: z.string(),
  researchAgentId: z.string().min(1).optional(),
  title: z.string(),
  description: z.string(),
  type: z.enum(ResearchTaskType),
});

const researchTaskScrapeUpdateSchema = updateResearchTaskSchema.extend({
  urls: z.array(z.url()).min(1),
  canDiscoverLinks: z.boolean(),
});

type UpdateResearchTaskParameters = z.infer<typeof updateResearchTaskSchema>;

interface UpdateResearchTaskAdapters {
  db: {
    researchTasks: IResearchTaskRepository;
  };
}

export const update = async (
  user: IUserDocument,
  parameters: UpdateResearchTaskParameters,
  adapters: UpdateResearchTaskAdapters,
  /** The editor's current accounts, stored again on a task the scheduler starts. Called for no other task. */
  resolveAccounts?: () => Promise<Required<ScheduledWorkAccounts>>
): Promise<IResearchTask> => {
  const { id, researchAgentId, title, description } = secureParameters(parameters, updateResearchTaskSchema);

  const researchTask = await adapters.db.researchTasks.findByIdAndUserId(id, user.id);

  // A task under another agent answers like a missing one, so the path cannot probe task ids.
  if (!researchTask || (researchAgentId && researchTask.researchAgentId !== researchAgentId)) {
    throw new NotFoundError('Research task not found');
  }

  if (researchTask.status === ResearchTaskStatus.PROCESSING) {
    throw new UnprocessableEntityError('Cannot update a research task that is currently processing');
  }

  researchTask.title = title;
  researchTask.description = description;
  const base: Pick<IResearchTask, 'id' | 'title' | 'description'> = { id: researchTask.id, title, description };
  let changes: Partial<IResearchTask> = base;
  let unset: 'organizationId'[] | undefined;

  if (researchTask.type === ResearchTaskType.SCRAPE) {
    const { urls, canDiscoverLinks } = secureParameters(parameters, researchTaskScrapeUpdateSchema);
    researchTask.urls = urls;
    researchTask.canDiscoverLinks = canDiscoverLinks;
    changes = { ...base, urls, canDiscoverLinks } satisfies Partial<IResearchTaskScrape>;
  }

  if (researchTask.executionType !== ResearchTaskExecutionType.ON_DEMAND && resolveAccounts) {
    const { payerOrganizationId, workingOrganizationId } = await resolveAccounts();
    researchTask.payerOrganizationId = payerOrganizationId;
    researchTask.organizationId = workingOrganizationId ?? undefined;
    changes = {
      ...changes,
      payerOrganizationId,
      ...(workingOrganizationId && { organizationId: workingOrganizationId }),
    };
    if (!workingOrganizationId) unset = ['organizationId'];
  }

  await adapters.db.researchTasks.update(changes, unset && { unset });

  return researchTask;
};
