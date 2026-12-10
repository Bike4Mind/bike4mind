import { buildDirectorSystemContext, studioDirectorBriefing, type StudioDirectorBriefing } from '@bike4mind/common';
import type { CompletionMessage } from './completions';
import type { ProductionToolContext } from './tools/productionTools';

/**
 * A session the Direct button started (ChatSession.productionId) runs every turn as the director: the production
 * tools are offered and the director context joins the system message. The desktop half of
 * apps/workers/src/queueHandlers/agentExecutor.directedSession.ts; kept pure so it is testable without ChatService.
 */

/**
 * The production's template, tone, length and steps, read fresh each turn so a brief edit reaches the next turn.
 * Undefined when it cannot be read, which directs it as an ad, as the web executor does.
 */
export async function loadDirectorBriefing(
  production: Pick<ProductionToolContext, 'client' | 'compositionId'>,
  warn: (message: string) => void
): Promise<StudioDirectorBriefing | undefined> {
  try {
    return studioDirectorBriefing(await production.client.get(production.compositionId));
  } catch (error) {
    warn(`CHAT: could not read the directed production; directing it as an ad: ${String(error)}`);
    return undefined;
  }
}

/**
 * The system message with the director context appended to its per-session tail, after everything sessions share,
 * so the cached prefix is untouched. Unchanged for an undirected session.
 */
export function withDirectorContext(
  message: CompletionMessage,
  compositionId: string | undefined,
  briefing: StudioDirectorBriefing | undefined
): CompletionMessage {
  if (!compositionId || typeof message.content !== 'string') return message;
  return {
    ...message,
    content: `${message.content}\n\n${buildDirectorSystemContext(compositionId, briefing)}`,
  };
}
