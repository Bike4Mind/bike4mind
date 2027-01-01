import { IFabFileRepository, IChatHistoryItemRepository, ISessionRepository } from '@bike4mind/common';
import { NotFoundError, secureParameters } from '@bike4mind/utils';
import { z } from 'zod';
import { GetFabFileAdapter } from './get';
import { NotebookFilesAdapter, NotebookReader, readNotebookFiles } from './notebookFiles';

const listFabFilesByQuestSchema = z.object({
  questId: z.string(),
});

type ListFabFilesByQuestParameters = z.infer<typeof listFabFilesByQuestSchema>;

type ListFabFilesByQuestAdapters = NotebookFilesAdapter & {
  db: GetFabFileAdapter['db'] & {
    sessions: ISessionRepository;
    fabFiles: IFabFileRepository;
    chatHistories: IChatHistoryItemRepository;
  };
};

export const listFabFilesByQuest = async (
  userId: string,
  parameters: ListFabFilesByQuestParameters,
  { db, storage, logger }: ListFabFilesByQuestAdapters,
  { notebookReader }: { notebookReader?: NotebookReader } = {}
) => {
  const { questId } = secureParameters(parameters, listFabFilesByQuestSchema);

  const user = await db.users.findById(userId);
  if (!user) throw new NotFoundError('User not found');

  const quest = await db.chatHistories.findById(questId);
  if (!quest) {
    throw new NotFoundError('Quest not found');
  }

  // Check if user has access to the session containing this quest
  const session = await db.sessions.shareable.findAccessibleById(notebookReader ?? user, quest.sessionId);
  if (!session) {
    throw new NotFoundError('Quest not found');
  }

  // Get fabFileIds from the quest (message-level files)
  const fabFileIds = quest.fabFileIds || [];

  if (fabFileIds.length === 0) {
    return { files: [], omittedCount: 0 };
  }

  const fabFiles = await db.fabFiles.findAllByIds(fabFileIds);

  return readNotebookFiles(userId, { session, messages: [quest], linkedFiles: fabFiles }, { db, storage, logger });
};
