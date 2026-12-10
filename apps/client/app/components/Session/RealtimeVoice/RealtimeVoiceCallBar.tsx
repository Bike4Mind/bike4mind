import React, { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { formatElapsed, getCallBarKind, getLiveState, type CallBarKind } from './callBarState';
import { RealtimeVoiceCallBarView } from './RealtimeVoiceCallBarView';
import { isRealtimeCallActive, useRealtimeVoiceStore } from './useRealtimeVoice';
import { useStartRealtimeCall } from './useStartRealtimeCall';

export const IN_CALL_PLACEHOLDER = 'Speak, or type a message';

/** The composer placeholder while a call is starting or live; null otherwise. */
export function getInCallPlaceholder(kind: CallBarKind | null): string | null {
  return kind === 'connecting' || kind === 'live' ? IN_CALL_PLACEHOLDER : null;
}

/**
 * Offers composer text to the call. True means the call owns the send: it went in, or the field
 * was empty, or the call is still connecting and the text waits in the field. False (no call)
 * leaves it to the normal chat send.
 */
export function sendComposerTextIntoCall(text: string, onSent: () => void): boolean {
  const voice = useRealtimeVoiceStore.getState();
  if (!isRealtimeCallActive(voice.phase)) return false;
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
  const lastErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    if (errorMessage && errorMessage !== lastErrorRef.current) {
      lastErrorRef.current = errorMessage;
      toast.error(errorMessage);
    } else if (!errorMessage) {
      lastErrorRef.current = null;
    }
  }, [enabled, errorMessage]);
}

export interface RealtimeVoiceCallBarProps {
  currentSessionId: string | null;
  text: string;
  onTextSent: () => void;
}

export const RealtimeVoiceCallBar: React.FC<RealtimeVoiceCallBarProps> = ({ currentSessionId, text, onTextSent }) => {
  const phase = useRealtimeVoiceStore(s => s.phase);
  const dropped = useRealtimeVoiceStore(s => s.dropped);
  const mode = useRealtimeVoiceStore(s => s.mode);
  const muted = useRealtimeVoiceStore(s => s.muted);
  const connectedAt = useRealtimeVoiceStore(s => s.connectedAt);
  const toggleMute = useRealtimeVoiceStore(s => s.toggleMute);
  const end = useRealtimeVoiceStore(s => s.end);
  const dismissDropped = useRealtimeVoiceStore(s => s.dismissDropped);
  const { startCall, creditsModal } = useStartRealtimeCall(currentSessionId);
  const kind = getCallBarKind(phase, dropped);
  const isMobile = useIsMobile();

  // Ticks only while live, so a dropped call holds the time it lasted.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (kind !== 'live') return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [kind]);

  if (!kind) return null;

  return (
    <>
      <RealtimeVoiceCallBarView
        kind={kind}
        liveState={getLiveState({ mode, muted })}
        elapsed={connectedAt === null ? '' : formatElapsed(now - connectedAt)}
        isMuted={muted}
        hasText={text.trim() !== ''}
        onToggleMute={toggleMute}
        onEnd={end}
        onSend={() => sendComposerTextIntoCall(text, onTextSent)}
        onCallAgain={startCall}
        onDismiss={dismissDropped}
        isMobile={isMobile}
      />
      {creditsModal}
    </>
  );
};
