import type { IMessageDataToClient, StreamedChatCompletionAction } from '@bike4mind/common';
import type { z } from 'zod';
import { frameBytes, WS_MAX_FRAME_BYTES } from './deliveryFailure';

type ChatFrame = z.infer<typeof StreamedChatCompletionAction>;

const fits = (frame: unknown): boolean => frameBytes(frame) <= WS_MAX_FRAME_BYTES;

/**
 * The frame as a socket can take it. A chat frame over the limit loses its prompt first, then
 * everything but the turn's state, with `contentOmitted` telling the client to load the saved
 * message instead. Any other action is returned as it is.
 */
export function fitFrame(action: IMessageDataToClient): IMessageDataToClient {
  if (action.action !== 'streamed_chat_completion' || !action.quest || fits(action)) return action;

  const { prompt: _prompt, ...quest } = action.quest;
  const withoutPrompt: ChatFrame = { ...action, quest };
  if (fits(withoutPrompt)) return withoutPrompt;

  const { id, sessionId, type, status, errorCode, creditsUsed, updatedAt } = quest;
  const state: ChatFrame = {
    action: action.action,
    contentOmitted: true,
    quest: { id, sessionId, type, status, errorCode, creditsUsed, updatedAt },
  };
  const { pendingAction, fallbackInfo, turnTiming } = quest;
  const detailed: ChatFrame = {
    ...state,
    statusMessage: action.statusMessage,
    ...(action.turnProgress ? { turnProgress: action.turnProgress } : {}),
    quest: {
      ...state.quest,
      // Clients read a frame without it as "nothing waiting for approval".
      ...(pendingAction ? { pendingAction } : {}),
      ...(fallbackInfo ? { fallbackInfo } : {}),
      ...(turnTiming ? { turnTiming } : {}),
    },
  };
  return fits(detailed) ? detailed : state;
}
