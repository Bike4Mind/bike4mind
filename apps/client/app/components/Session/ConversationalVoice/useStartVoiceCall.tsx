import React, { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { estimateElevenLabsConversationalCost } from '@bike4mind/voice';
import { MAX_SESSION_SECONDS } from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { useUser } from '@client/app/contexts/UserContext';
import CreditsModal from '@client/app/components/subscription/CreditsModal';
import { useConversationalVoiceStore } from './useConversationalVoice';

// The up-front hold POST /api/voice/v2/sessions takes (unused credits are refunded on end).
export const HOLD_CREDITS = estimateElevenLabsConversationalCost(MAX_SESSION_SECONDS).creditsToReserve;

/**
 * Starts a Voice v2 call behind the credits gate, for the start button and the dropped bar's Call
 * again. Render `creditsModal`: startCall opens it instead of calling when the balance is short.
 */
export function useStartVoiceCall(currentSessionId: string | null) {
  const navigate = useNavigate();
  const start = useConversationalVoiceStore(s => s.start);
  const enforceCredits = !!useGetSettingsValue('enforceCredits');
  const { currentUser } = useUser();
  const [creditsOpen, setCreditsOpen] = useState(false);
  // The server charges the personal balance, so compare against that, not the selected account.
  // An unloaded user is not "broke": don't gate, the server's insufficient-credits check is the backstop.
  const needsCredits = enforceCredits && !!currentUser && (currentUser.currentCredits ?? 0) < HOLD_CREDITS;

  const startCall = () => {
    if (needsCredits) {
      setCreditsOpen(true);
      return;
    }
    void start({
      // No model: the server answers with the caller's voice model setting, not the chat's model.
      sessionId: currentSessionId ?? undefined,
      onSessionResolved: (id, isNew) => {
        // The store (and the live call) survive this route remount.
        if (isNew) navigate({ to: `/notebooks/${id}` });
      },
    });
  };

  const creditsModal = <CreditsModal open={creditsOpen} onClose={() => setCreditsOpen(false)} />;

  return { needsCredits, startCall, creditsModal };
}
