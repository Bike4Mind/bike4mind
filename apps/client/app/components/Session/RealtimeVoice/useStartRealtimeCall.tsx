import React, { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { estimateElevenLabsConversationalCost } from '@bike4mind/voice';
import { MAX_SESSION_SECONDS } from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { useUser } from '@client/app/contexts/UserContext';
import CreditsModal from '@client/app/components/subscription/CreditsModal';
import { useRealtimeVoiceStore } from './useRealtimeVoice';

// The up-front hold POST /api/voice/realtime/sessions takes; unused credits are refunded on end.
export const HOLD_CREDITS = estimateElevenLabsConversationalCost(MAX_SESSION_SECONDS).creditsToReserve;

/**
 * Starts a realtime call behind the credits gate, for the start button and the dropped bar's Call
 * again. Render `creditsModal`: startCall opens it instead of calling when the balance is short.
 */
export function useStartRealtimeCall(currentSessionId: string | null) {
  const navigate = useNavigate();
  const start = useRealtimeVoiceStore(s => s.start);
  const enforceCredits = !!useGetSettingsValue('enforceCredits');
  const { currentUser } = useUser();
  const [creditsOpen, setCreditsOpen] = useState(false);
  // The server charges the personal balance. An unloaded user is not gated here: the server refuses.
  const needsCredits = enforceCredits && !!currentUser && (currentUser.currentCredits ?? 0) < HOLD_CREDITS;

  const startCall = () => {
    if (needsCredits) setCreditsOpen(true);
    else
      void start(currentSessionId ?? undefined, {
        // The exchanges are saved there; the store, and the live call, survive the route remount.
        onSessionResolved: (id, isNew) => {
          if (isNew) void navigate({ to: `/notebooks/${id}` });
        },
      });
  };

  const creditsModal = <CreditsModal open={creditsOpen} onClose={() => setCreditsOpen(false)} />;

  return { needsCredits, startCall, creditsModal };
}
