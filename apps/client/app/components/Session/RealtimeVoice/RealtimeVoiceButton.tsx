import { Box, IconButton, Tooltip, Typography } from '@mui/joy';
import GraphicEq from '@mui/icons-material/GraphicEq';
import React, { useId, useState } from 'react';
import { estimateElevenLabsConversationalCost } from '@bike4mind/voice';
import { MAX_SESSION_SECONDS } from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { useUser } from '@client/app/contexts/UserContext';
import CreditsModal from '@client/app/components/subscription/CreditsModal';
import { visuallyHidden } from '@client/app/utils/a11yStyles';
import { toolbarIconSx } from '@client/app/components/Session/toolbarIconSx';
import RealtimeVoiceCallScreen from './RealtimeVoiceCallScreen';
import { useRealtimeVoiceStore } from './useRealtimeVoice';

// The pricing POST /api/voice/realtime/sessions reserves against and /end bills pro rata per second.
const CREDITS_PER_MINUTE = estimateElevenLabsConversationalCost(60).creditsToReserve;
const HOLD_CREDITS = estimateElevenLabsConversationalCost(MAX_SESSION_SECONDS).creditsToReserve;
const COST_HINT = `About ${CREDITS_PER_MINUTE.toLocaleString('en-US')} credits/min, billed by the second`;
const HOLD_HINT = `Voice calls need ${HOLD_CREDITS.toLocaleString('en-US')} credits to start. Unused credits are refunded.`;
const START_LABEL = 'Voice call';

export interface RealtimeVoiceButtonProps {
  currentSessionId: string | null;
}

/**
 * Toolbar control for realtime voice: one click opens the call screen and starts the call. The
 * call itself lives in a module-level store, so the screen comes back if this button remounts.
 */
const RealtimeVoiceButton: React.FC<RealtimeVoiceButtonProps> = ({ currentSessionId }) => {
  const enabled = useGetSettingsValue('voiceRealtimeEnabled');
  const enforceCredits = !!useGetSettingsValue('enforceCredits');
  const { currentUser } = useUser();
  const start = useRealtimeVoiceStore(s => s.start);
  const [creditsOpen, setCreditsOpen] = useState(false);
  const hintId = useId();

  if (!enabled) return null;

  // The server charges the personal balance. An unloaded user is not gated here: the server refuses.
  const needsCredits = enforceCredits && !!currentUser && (currentUser.currentCredits ?? 0) < HOLD_CREDITS;
  const hint = needsCredits ? HOLD_HINT : COST_HINT;
  const call = () => void start(currentSessionId ?? undefined);

  return (
    <>
      <Tooltip
        placement="top"
        describeChild
        title={
          <Box>
            {START_LABEL}
            <Typography level="body-xs" textColor="inherit" data-testid="realtime-voice-cost-hint">
              {hint}
            </Typography>
          </Box>
        }
      >
        <IconButton
          size="sm"
          variant="outlined"
          color="neutral"
          onClick={needsCredits ? () => setCreditsOpen(true) : call}
          data-testid="realtime-voice-btn"
          aria-label={START_LABEL}
          aria-describedby={hintId}
        >
          <GraphicEq sx={toolbarIconSx()} />
          <Box component="span" id={hintId} sx={visuallyHidden}>
            {hint}
          </Box>
        </IconButton>
      </Tooltip>
      <RealtimeVoiceCallScreen onCallAgain={call} />
      <CreditsModal open={creditsOpen} onClose={() => setCreditsOpen(false)} />
    </>
  );
};

export default RealtimeVoiceButton;
