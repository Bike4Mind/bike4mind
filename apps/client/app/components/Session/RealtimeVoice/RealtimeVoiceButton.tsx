import { Box, IconButton, Tooltip, Typography } from '@mui/joy';
import GraphicEq from '@mui/icons-material/GraphicEq';
import React, { useId } from 'react';
import { estimateElevenLabsConversationalCost } from '@bike4mind/voice';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { visuallyHidden } from '@client/app/utils/a11yStyles';
import { toolbarIconSx } from '@client/app/components/Session/toolbarIconSx';
import { HOLD_CREDITS, useStartRealtimeCall } from './useStartRealtimeCall';

// The pricing POST /api/voice/realtime/sessions reserves against and /end bills pro rata per second.
const CREDITS_PER_MINUTE = estimateElevenLabsConversationalCost(60).creditsToReserve;
const COST_HINT = `About ${CREDITS_PER_MINUTE.toLocaleString('en-US')} credits/min, billed by the second`;
const HOLD_HINT = `Voice calls need ${HOLD_CREDITS.toLocaleString('en-US')} credits to start. Unused credits are refunded.`;
const START_LABEL = 'Voice call';

export interface RealtimeVoiceButtonProps {
  currentSessionId: string | null;
}

/**
 * Toolbar control for realtime voice: one click starts the call. The call itself lives in a
 * module-level store, so it outlives this button.
 */
const RealtimeVoiceButton: React.FC<RealtimeVoiceButtonProps> = ({ currentSessionId }) => {
  const enabled = useGetSettingsValue('voiceRealtimeEnabled');
  const { needsCredits, startCall, creditsModal } = useStartRealtimeCall(currentSessionId);
  const hintId = useId();
  const isMobile = useIsMobile();

  if (!enabled) return null;

  const hint = needsCredits ? HOLD_HINT : COST_HINT;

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
          onClick={startCall}
          data-testid="realtime-voice-btn"
          aria-label={START_LABEL}
          aria-describedby={hintId}
          sx={isMobile ? { width: 38 } : undefined}
        >
          <GraphicEq sx={toolbarIconSx()} />
          <Box component="span" id={hintId} sx={visuallyHidden}>
            {hint}
          </Box>
        </IconButton>
      </Tooltip>
      {creditsModal}
    </>
  );
};

export default RealtimeVoiceButton;
