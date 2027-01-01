import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { questRepository } from '@bike4mind/database/models/content/QuestModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { listSessionFilesContract } from '@bike4mind/common';
import { listFabFilesBySession } from '@bike4mind/services/fabFileService/listBySession';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { toObjectIdString } from '@bike4mind/server-utils/utils/objectId';
import { withSpaceReach } from '@bike4mind/server-utils/auth/spaceReach';
import { setOmittedFileCount } from '@server/files/setOmittedFileCount';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import {
  fileContentUrl,
  signFabFileGet,
  type FabFileSignOptions,
} from '@bike4mind/server-utils/files/browserFileSigner';

/** `browser`: the SPA's legacy alias gets the stable app URL (browserFileSigner.ts); API callers keep a raw S3 link. */
export const sessionFilesHandler = ({ browser }: { browser: boolean }) =>
  nextRouteForContract(listSessionFilesContract, {
    // Reading what a session holds is not a metered action; only the per-minute burst limit applies.
    exemptReadsFromDailyRateLimit: true,
  }).get(async (req, res) => {
    // Canonicalized: the session lookup casts and so matches any casing, but the chat-history query
    // below hits `sessionId: { type: String }` (QuestModel), which does byte equality - an uppercase id
    // would drop every chat-attached file. A malformed id names a session that cannot exist: 404.
    const sessionId = toObjectIdString(req.validatedParams.id);
    if (!sessionId) throw new NotFoundError('Session not found');

    const { files, omittedCount } = await listFabFilesBySession(
      req.user.id,
      { sessionId },
      {
        db: {
          chatHistories: questRepository,
          fabFiles: fabFileRepository,
          sessions: sessionRepository,
          users: userRepository,
          adminSettings: adminSettingsRepository,
        },
        storage: {
          generateSignedUrl: async (path: string, expireInSeconds: number, options?: FabFileSignOptions) => {
            return await signFabFileGet(path, expireInSeconds, options);
          },
          ...(browser && { contentUrl: fileContentUrl }),
        },
        logger: req.logger,
      },
      { notebookReader: await withSpaceReach(req.user) }
    );

    setOmittedFileCount(res, omittedCount);
    return res.json(files);
  });

export default sessionFilesHandler({ browser: false });

export const config = {
  api: {
    externalResolver: true,
  },
};
