import type { TutorialRunAction } from '@bike4mind/common';
import type { TutorialRequest } from '@bike4mind/server-utils/tutorials/routes/types';
import type { UsableModelCheck } from '@bike4mind/server-utils/tutorials/visibility';
import { listCallerImageModels } from '@server/utils/callerImageModels';

/** The run actions that decide whether a walk may begin; the in-walk ones never re-check a model. */
const ENTRY_ACTIONS: ReadonlySet<TutorialRunAction> = new Set(['modules', 'start', 'resume']);

/**
 * Answers core tutorials' `usableModel` requirements for this request's user: checked on the entry actions,
 * `unchecked` on the rest, so a model that goes away mid-walk does not 404 the walk's own writes, and a step
 * does not pay for the lookup.
 */
export function tutorialUsableModel(req: TutorialRequest, action: TutorialRunAction): UsableModelCheck | 'unchecked' {
  if (!ENTRY_ACTIONS.has(action)) return 'unchecked';
  // One lookup per kind per request, however many tutorials name it.
  const answers = new Map<string, Promise<boolean>>();
  return kind => {
    let answer = answers.get(kind);
    if (!answer) {
      answer = usable(req, kind);
      answers.set(kind, answer);
    }
    return answer;
  };
}

// A failed lookup hides only the tutorials that need the model, not the whole route.
async function usable(req: TutorialRequest, kind: Parameters<UsableModelCheck>[0]): Promise<boolean> {
  try {
    switch (kind) {
      case 'image':
        return (await listCallerImageModels(req.user, req.logger)).length > 0;
    }
  } catch (err) {
    req.logger.warn('Could not read usable models for a tutorial requirement; hiding it', { kind, err });
    return false;
  }
}
