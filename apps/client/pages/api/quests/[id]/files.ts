import { baseApi } from '@server/middlewares/baseApi';
import { ApiKeyScope } from '@bike4mind/common';
import { listQuestFiles } from '@server/files/listQuestFiles';
import { setOmittedFileCount } from '@server/files/setOmittedFileCount';
import { withSpaceReach } from '@bike4mind/server-utils/auth/spaceReach';

// Quest files are part of the documented chat-reply poll, so an AI scope
// (ai:chat / ai:generate) grants read here as well as notebooks:read. OR
// / "any of" semantics - see quests/[id]/index.ts.
const handler = baseApi({
  requiredScopes: [ApiKeyScope.READ_NOTEBOOKS, ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE],
})
  /**
   * Get all files from a quest (message-level files)
   */
  .get(async (req, res) => {
    const userId = req.user!.id;
    const { id } = req.query as { id?: string };

    const { files, omittedCount } = await listQuestFiles(userId, id!, {
      browser: true,
      notebookReader: await withSpaceReach(req.user!),
      logger: req.logger,
    });

    setOmittedFileCount(res, omittedCount);
    return res.json(files);
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
