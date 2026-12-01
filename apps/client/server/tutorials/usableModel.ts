import type { TutorialRequest } from '@bike4mind/server-utils/tutorials/routes/types';
import type { UsableModelCheck } from '@bike4mind/server-utils/tutorials/visibility';
import { listCallerImageModels } from '@server/utils/callerImageModels';

/** Answers core tutorials' `usableModel` requirements for this request's user. */
export const tutorialUsableModel =
  (req: TutorialRequest): UsableModelCheck =>
  async kind => {
    switch (kind) {
      case 'image':
        return (await listCallerImageModels(req.user, req.logger)).length > 0;
    }
  };
