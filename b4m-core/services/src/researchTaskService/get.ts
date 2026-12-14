import { IUserDocument } from '@bike4mind/common';
import { NotFoundError } from '@bike4mind/common';
import { secureParameters } from '@bike4mind/utils';
import { IResearchDataRepository, IResearchTaskRepository, IResearchTaskWithData } from '@bike4mind/common';
import { z } from 'zod';
import { generateSignedUrl, type GetFabFileAdapter } from '../fabFileService/get';

const getResearchTaskSchema = z.object({
  id: z.string().min(1),
  researchAgentId: z.string().min(1).optional(),
});

type GetResearchTaskParameters = z.infer<typeof getResearchTaskSchema>;

interface GetResearchTaskAdapters {
  db: {
    researchTasks: IResearchTaskRepository;
    researchData: IResearchDataRepository;
  };
  storage: GetFabFileAdapter['storage'];
}

export const get = async (
  user: IUserDocument,
  parameters: GetResearchTaskParameters,
  adapters: GetResearchTaskAdapters
): Promise<IResearchTaskWithData> => {
  const { id, researchAgentId } = secureParameters(parameters, getResearchTaskSchema);

  const researchTask = await adapters.db.researchTasks.findByIdAndUserId(id, user.id);

  // A task under another agent answers like a missing one, so the path cannot probe task ids.
  if (!researchTask || (researchAgentId && researchTask.researchAgentId !== researchAgentId)) {
    throw new NotFoundError('Research task not found');
  }

  const researchData = await adapters.db.researchData.findAllByResearchTaskIdWithFiles(
    researchTask.id,
    researchTask.userId
  );

  const signedResearchData = await Promise.all(
    researchData
      .filter(data => String(data.fabFile.userId) === researchTask.userId)
      .map(async data => ({
        ...data,
        fabFile: await generateSignedUrl(data.fabFile, { storage: adapters.storage } as GetFabFileAdapter),
      }))
  );

  return {
    ...researchTask,
    researchData: signedResearchData,
  };
};
