import React, { useEffect, useState } from 'react';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { formatElapsed, getCallBarKind, getLiveState, type CallBarKind } from './callBarState';
import { useConversationalVoiceStore } from './useConversationalVoice';
import { VoiceCallBar } from './VoiceCallBar';

export const IN_CALL_PLACEHOLDER = 'Speak, or type a message';

/** The composer placeholder while a call is starting, live or reconnecting; null otherwise. */
export function getInCallPlaceholder(kind: CallBarKind | null): string | null {
  return kind === 'connecting' || kind === 'live' || kind === 'reconnecting' ? IN_CALL_PLACEHOLDER : null;
}

/**
 * Offers composer text to a live call. True means the call owns the send (it went in, or the
 * field was empty and nothing should happen); false leaves it to the normal chat send.
 */
export function sendComposerTextIntoCall(text: string, onSent: () => void): boolean {
  const voice = useConversationalVoiceStore.getState();
  if (voice.phase !== 'connected') return false;
  if (!text.trim()) return true;
  if (!voice.sendText(text)) return false;
  onSent();
  return true;
}

export interface ConversationalVoiceCallBarProps {
  currentSessionId: string | null;
  reasoningModelId?: string;
  isGenerating: boolean;
  compact: boolean;
  text: string;
  onTextSent: () => void;
}

export const ConversationalVoiceCallBar: React.FC<ConversationalVoiceCallBarProps> = ({
  currentSessionId,
  reasoningModelId,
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
  const start = useConversationalVoiceStore(s => s.start);
  const dismissDropped = useConversationalVoiceStore(s => s.dismissDropped);
  const { data: models } = useModelInfo();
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
      onCallAgain={() => void start({ sessionId: currentSessionId ?? undefined, reasoningModelId })}
      onDismiss={dismissDropped}
    />
  );
};
