import { markedTurn, samePrompt, type TutorialStep } from '@bike4mind/common';
import type { TutorialQuest } from './types';

/**
 * Where a prompt step's recorded turn stands, read from the session's quests.
 * - `answered`: the recorded reply for the turn has landed.
 * - `sending`: a copy of the prompt is still in flight.
 * - `failed`: every copy sent settled without the recorded reply, e.g. a refused send the client settles
 *   as an error bubble (see createOptimisticQuest in utils/llm.ts). The server never took the turn, so
 *   sending the prompt again still gets the recorded reply.
 */
export type PromptTurnState = 'unsent' | 'sending' | 'failed' | 'answered';

const settled = (quest: TutorialQuest) => quest.status === 'done' || quest.status === 'stopped';

export function promptTurnState(
  step: Pick<TutorialStep, 'prompt' | 'turn'>,
  quests: readonly TutorialQuest[]
): PromptTurnState {
  const recorded = quests.filter(q => markedTurn(q) === step.turn);
  // Looser than settled() on purpose: the marker only lands with the recorded reply, so a marked quest that is
  // not still streaming holds it, whatever (or whether) its status reads.
  if (recorded.some(q => q.status !== 'running')) return 'answered';
  if (recorded.length > 0) return 'sending';
  const { prompt } = step;
  if (!prompt) return 'unsent';
  const copies = quests.filter(q => q.prompt && samePrompt(q.prompt, prompt) && markedTurn(q) === undefined);
  if (copies.length === 0) return 'unsent';
  return copies.some(q => !settled(q)) ? 'sending' : 'failed';
}
