import type { ChatSessionSummary } from '@shared/chat';
import { rootSessionOf } from '@shared/needsYou';
import { descendantsOf } from '@shared/spawnTree';
import { personasUnder } from '@shared/stagePersonas';

/**
 * The scene names of `callerId`'s own agents (every live descendant), as the stage of its spawn
 * root draws them: a descendant opens in its root's scene, so that is the one the user sees.
 * Only the caller's tree is walked, so this stays cheap however many sessions exist.
 */
export function sceneNamesOf(sessions: readonly ChatSessionSummary[], callerId: string): Map<string, string> {
  const rootId = rootSessionOf(sessions, callerId);
  const personas = personasUnder(sessions, rootId);
  const names = new Map<string, string>();
  const own =
    rootId === callerId ? [...personas.keys()] : descendantsOf(sessions, callerId).map(({ session }) => session.id);
  for (const id of own) {
    const persona = personas.get(id);
    if (persona) names.set(id, persona.name);
  }
  return names;
}
