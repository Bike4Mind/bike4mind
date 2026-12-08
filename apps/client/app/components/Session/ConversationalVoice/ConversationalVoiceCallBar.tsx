import React, { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { formatElapsed, getCallBarKind, getLiveState, type CallBarKind } from './callBarState';
import { isCallActivePhase, useConversationalVoiceStore } from './useConversationalVoice';
import { useStartVoiceCall } from './useStartVoiceCall';
import { VoiceCallBar } from './VoiceCallBar';

export const IN_CALL_PLACEHOLDER = 'Speak, or type a message';

/** The composer placeholder while a call is starting, live or reconnecting; null otherwise. */
export function getInCallPlaceholder(kind: CallBarKind | null): string | null {
  return kind === 'connecting' || kind === 'live' || kind === 'reconnecting' ? IN_CALL_PLACEHOLDER : null;
}

/**
 * Offers composer text to the call. True means the call owns the send: it went in, or the field
 * was empty, or the call is still (re)connecting and the text waits in the field. False (no call,
 * or it ended) leaves it to the normal chat send.
 */
export function sendComposerTextIntoCall(text: string, onSent: () => void): boolean {
  const voice = useConversationalVoiceStore.getState();
  if (!isCallActivePhase(voice.phase)) return false;
  if (voice.phase !== 'connected' || !text.trim()) return true;
  if (!voice.sendText(text)) return false;
  onSent();
  return true;
}

/**
 * Toasts each call error once. Lives in the always-mounted toolbar: a failed connect sets the error
 * and drops the bar in one update, which can unmount whatever showed the call.
 */
export function useCallErrorToast(): void {
  const errorMessage = useConversationalVoiceStore(s => s.errorMessage);
  const lastErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (errorMessage && errorMessage !== lastErrorRef.current) {
      lastErrorRef.current = errorMessage;
      toast.error(errorMessage);
    } else if (!errorMessage) {
      lastErrorRef.current = null;
    }
  }, [errorMessage]);
}

export interface ConversationalVoiceCallBarProps {
  currentSessionId: string | null;
  isGenerating: boolean;
  compact: boolean;
  text: string;
  onTextSent: () => void;
}

export const ConversationalVoiceCallBar: React.FC<ConversationalVoiceCallBarProps> = ({
  currentSessionId,
  isGenerating,
  compact,
  text,
  onTextSent,
}) => {
  const phase = useConversationalVoiceStore(s => s.phase);
  const dropped = useConversationalVoiceStore(s => s.dropped);
  const mode = useConversationalVoiceStore(s => s.mode);
  const isMuted = useConversationalVoiceStore(s => s.isMuted);
  const connectedAt = useConversationalVoiceStore(s => s.connectedAt);
  const setMuted = useConversationalVoiceStore(s => s.setMuted);
  const end = useConversationalVoiceStore(s => s.end);
  const dismissDropped = useConversationalVoiceStore(s => s.dismissDropped);
  const reasoningModelId = useConversationalVoiceStore(s => s.reasoningModelId);
  const { data: models } = useModelInfo();
  const { startCall, creditsModal } = useStartVoiceCall(currentSessionId);
  const kind = getCallBarKind(phase, dropped);

  // Ticks only while live, so reconnecting and dropped hold the time the connection was lost.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (kind !== 'live') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [kind]);

  if (!kind) return null;

  const modelName = reasoningModelId ? (models?.find(m => m.id === reasoningModelId)?.name ?? reasoningModelId) : null;

  return (
    <>
      <VoiceCallBar
        kind={kind}
        liveState={getLiveState({ mode, isMuted, isGenerating })}
        elapsed={connectedAt === null ? '' : formatElapsed(now - connectedAt)}
        modelName={modelName}
        isMuted={isMuted}
        hasText={text.trim() !== ''}
        compact={compact}
        onToggleMute={() => setMuted(!isMuted)}
        onEnd={() => void end()}
        onSend={() => sendComposerTextIntoCall(text, onTextSent)}
        onCallAgain={startCall}
        onDismiss={dismissDropped}
      />
      {creditsModal}
    </>
  );
};
