import {
  IFabFileRepository,
  IChatHistoryItemRepository,
  ISessionRepository,
  NotFoundError,
  secureParameters,
} from '@bike4mind/common';
import { z } from 'zod';
import { GetFabFileAdapter } from './get';
import { NotebookFilesAdapter, NotebookReader, readNotebookFiles } from './notebookFiles';

const listFabFilesBySessionSchema = z.object({
  sessionId: z.string(),
});

type ListFabFilesBySessionParameters = z.infer<typeof listFabFilesBySessionSchema>;

type ListFabFilesBySessionAdapters = NotebookFilesAdapter & {
  db: GetFabFileAdapter['db'] & {
    sessions: ISessionRepository;
    fabFiles: IFabFileRepository;
    chatHistories: IChatHistoryItemRepository;
  };
};

export const listFabFilesBySession = async (
  userId: string,
  parameters: ListFabFilesBySessionParameters,
  { db, storage, logger }: ListFabFilesBySessionAdapters,
  { notebookReader }: { notebookReader?: NotebookReader } = {}
) => {
  const { sessionId } = secureParameters(parameters, listFabFilesBySessionSchema);

  const user = await db.users.findById(userId);
  if (!user) throw new NotFoundError('User not found');

  const session = await db.sessions.shareable.findAccessibleById(notebookReader ?? user, sessionId);
  if (!session) {
    throw new NotFoundError('Session not found');
  }

  const chatHistories = await db.chatHistories.findAllBySessionId(sessionId);
  const chatHistoryFabFileIds = chatHistories
    .map(chatHistory => chatHistory.fabFileIds)
    .flat()
    .filter(f => f !== undefined);

  const [linkedFiles, generatedFiles] = await Promise.all([
    db.fabFiles.findAllByIds([...(session.knowledgeIds || []), ...(chatHistoryFabFileIds || [])]),
    db.fabFiles.findToolGeneratedBySessionId(session.id),
  ]);
  const linkedIds = new Set(linkedFiles.map(f => f.id));

  return readNotebookFiles(
    userId,
    {
      session,
      messages: chatHistories,
      linkedFiles,
      includeOwnerPins: true,
      otherFiles: generatedFiles.filter(f => !linkedIds.has(f.id)),
    },
    { db, storage, logger }
  );
};
