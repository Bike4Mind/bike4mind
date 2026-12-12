import React from 'react';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { getCallBarKind, getLiveState } from './callBarState';
import { sendComposerTextIntoCall } from './composerCall';
import { RealtimeVoiceCallBarView } from './RealtimeVoiceCallBarView';
import { useCallElapsed } from './useCallElapsed';
import { useRealtimeVoiceStore } from './useRealtimeVoice';
import { useStartRealtimeCall } from './useStartRealtimeCall';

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
  const elapsed = useCallElapsed(kind, connectedAt);

  if (!kind) return null;

  return (
    <>
      <RealtimeVoiceCallBarView
        kind={kind}
        liveState={getLiveState({ mode, muted })}
        elapsed={elapsed}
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
