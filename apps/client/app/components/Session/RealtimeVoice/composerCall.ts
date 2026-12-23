import { useEffect, useRef } from 'react';
import type { CallBarKind } from './callBarState';
import { isRealtimeCallActive, useRealtimeVoiceStore } from './useRealtimeVoice';
import { useShowVoiceErrorToast } from './voiceErrorToast';

// How the composer (SessionBottom, SessionToolbar) behaves around a realtime call.

export const IN_CALL_PLACEHOLDER = 'Speak, or type a message';

/** The composer placeholder while a call is starting or live; null otherwise. */
export function getInCallPlaceholder(kind: CallBarKind | null): string | null {
  return kind === 'connecting' || kind === 'live' ? IN_CALL_PLACEHOLDER : null;
}

/**
 * Offers composer text to the call. True means the call owns the send: it went in, or the field
 * was empty, or the call is still connecting and the text waits in the field. False (no call, or
 * a composer on a notebook other than the call's) leaves it to the normal chat send.
 */
export function sendComposerTextIntoCall(text: string, onSent: () => void, fromSessionId?: string | null): boolean {
  const voice = useRealtimeVoiceStore.getState();
  if (!isRealtimeCallActive(voice.phase)) return false;
  if (fromSessionId && voice.callSessionId && fromSessionId !== voice.callSessionId) return false;
  if (voice.phase !== 'connected' || !text.trim()) return true;
  if (!voice.sendText(text)) return false;
  onSent();
  return true;
}

/**
 * Toasts each call error once, except a drop, which the bar shows itself. Lives in the
 * always-mounted toolbar: a failed connect sets the error and drops the bar in one update.
 */
export function useRealtimeCallErrorToast(enabled: boolean): void {
  const errorMessage = useRealtimeVoiceStore(s => (s.dropped ? null : s.errorMessage));
  const errorCode = useRealtimeVoiceStore(s => s.errorCode);
  const showError = useShowVoiceErrorToast();
  const lastErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    if (errorMessage && errorMessage !== lastErrorRef.current) {
      lastErrorRef.current = errorMessage;
      showError(errorMessage, errorCode);
    } else if (!errorMessage) {
      lastErrorRef.current = null;
    }
  }, [enabled, errorMessage, errorCode, showError]);
}
