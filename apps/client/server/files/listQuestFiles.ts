import {
  adminSettingsRepository,
  fabFileRepository,
  questRepository,
  sessionRepository,
  userRepository,
} from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { fabFilesService } from '@bike4mind/services';
import {
  fileContentUrl,
  signFabFileGet,
  type FabFileSignOptions,
} from '@bike4mind/server-utils/files/browserFileSigner';

/**
 * The files attached to one quest, with a fresh signed `fileUrl` on each serveable file. Shared by
 * the SPA-internal `GET /api/quests/[id]/files` and the public `GET /api/v1/quests/[id]/files`, so
 * the DB and storage wiring cannot drift; the public route projects the result through toPublicFile.
 *
 * Throws NotFoundError for a quest that does not exist, or whose session the caller cannot see.
 * `browser` hands out the stable app URL (browserFileSigner.ts) instead of a raw S3 link.
 */
export async function listQuestFiles(
  userId: string,
  questId: string,
  {
    browser = false,
    notebookReader,
    logger,
  }: { browser?: boolean; notebookReader?: fabFilesService.NotebookReader; logger?: Pick<Logger, 'warn'> } = {}
) {
  return fabFilesService.listFabFilesByQuest(
    userId,
    { questId },
    {
      db: {
        chatHistories: questRepository,
        fabFiles: fabFileRepository,
        sessions: sessionRepository,
        users: userRepository,
        adminSettings: adminSettingsRepository,
      },
      storage: {
        generateSignedUrl: async (path: string, expireInSeconds: number, options?: FabFileSignOptions) =>
          signFabFileGet(path, expireInSeconds, options),
        ...(browser && { contentUrl: fileContentUrl }),
      },
      logger,
    },
    { notebookReader }
  );
}
