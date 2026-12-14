import { FEEDBACK_TURN_STATE_LIMITS, FeedbackType } from '@bike4mind/common';
import type { FeedbackTurnState, IChatHistoryItem } from '@bike4mind/common';

const TIMEOUT_PATTERN = /time(?:d)?[\s-]?out/i;

/**
 * What the client knows about a reply the server has no record of (an optimistic or failed turn),
 * so a report filed on it still points at something. The id is the client-generated one; it only
 * labels the row and the server never resolves it.
 */
export function buildUnsavedTurnState(
  message: Pick<IChatHistoryItem, 'id' | 'type' | 'reply' | 'promptMeta'>
): FeedbackTurnState | undefined {
  if (!message.id) return undefined;
  const errorText =
    message.type === 'error' ? message.reply?.slice(0, FEEDBACK_TURN_STATE_LIMITS.errorText) : undefined;
  const finishReason = message.promptMeta?.finishReason?.slice(0, FEEDBACK_TURN_STATE_LIMITS.finishReason);
  return {
    clientId: message.id.slice(0, FEEDBACK_TURN_STATE_LIMITS.clientId),
    ...(finishReason ? { finishReason } : {}),
    ...(errorText ? { errorText, timedOut: TIMEOUT_PATTERN.test(errorText) } : {}),
  };
}

const TAGS_BY_TYPE: Record<FeedbackType, string[]> = {
  [FeedbackType.BUG]: ['bug', 'bugReport'],
  [FeedbackType.FEEDBACK]: ['feedback'],
  [FeedbackType.THUMBS_UP]: [],
  [FeedbackType.THUMBS_DOWN]: [],
};

/** Tags follow the chosen type; a thumbs vote carries none (its type already says everything). */
export function tagsForFeedbackType(type: FeedbackType): string[] {
  return [...TAGS_BY_TYPE[type]];
}
