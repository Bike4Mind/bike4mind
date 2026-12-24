import axios from 'axios';
import {
  VOICE_CAPACITY_REACHED_ERROR_CODE,
  VOICE_FREE_PAUSED_ERROR_CODE,
  VOICE_FREE_PAUSED_MESSAGE,
  VOICE_PROVIDER_UNAVAILABLE_ERROR_CODE,
  VOICE_USER_LIMIT_ERROR_CODE,
} from '@bike4mind/common';

// The two busy codes share copy on purpose: the caller can do the same thing about both.
export const VOICE_BUSY_MESSAGE = 'Voice is busy right now. Try again in a few minutes.';
export const VOICE_USER_LIMIT_MESSAGE = 'You already have 2 voice calls open. End one to start another.';
export { VOICE_FREE_PAUSED_MESSAGE };
export const VOICE_START_FALLBACK_MESSAGE = 'Could not start the call. Try again.';

const MESSAGE_BY_CODE: Record<string, string> = {
  [VOICE_CAPACITY_REACHED_ERROR_CODE]: VOICE_BUSY_MESSAGE,
  [VOICE_PROVIDER_UNAVAILABLE_ERROR_CODE]: VOICE_BUSY_MESSAGE,
  [VOICE_USER_LIMIT_ERROR_CODE]: VOICE_USER_LIMIT_MESSAGE,
  [VOICE_FREE_PAUSED_ERROR_CODE]: VOICE_FREE_PAUSED_MESSAGE,
};

/**
 * The toast text for a refused voice call start, from either session route (Voice v2,
 * ConversationalVoice/useConversationalVoice.ts, and realtime Voice, ./useRealtimeVoice.ts): known
 * codes get fixed copy, anything else the server's own `error` text, never an HTTP status.
 */
export function formatVoiceStartError(err: unknown): string {
  if (!axios.isAxiosError(err)) return VOICE_START_FALLBACK_MESSAGE;
  const data: unknown = err.response?.data;
  if (!data || typeof data !== 'object') return VOICE_START_FALLBACK_MESSAGE;
  const { errorCode, error } = data as { errorCode?: unknown; error?: unknown };
  if (typeof errorCode === 'string' && MESSAGE_BY_CODE[errorCode]) return MESSAGE_BY_CODE[errorCode];
  return typeof error === 'string' && error ? error : VOICE_START_FALLBACK_MESSAGE;
}

/** The server's code for a refused voice call start, which voiceErrorToast.ts keys its Upgrade action on. */
export function voiceStartErrorCode(err: unknown): string | null {
  if (!axios.isAxiosError(err)) return null;
  const data: unknown = err.response?.data;
  if (!data || typeof data !== 'object') return null;
  const { errorCode } = data as { errorCode?: unknown };
  return typeof errorCode === 'string' ? errorCode : null;
}
