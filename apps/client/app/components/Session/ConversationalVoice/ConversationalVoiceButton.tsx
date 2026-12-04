import { Box, IconButton, Tooltip, Typography } from '@mui/joy';
import GraphicEq from '@mui/icons-material/GraphicEq';
import React, { useId } from 'react';
import { estimateElevenLabsConversationalCost } from '@bike4mind/voice';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { visuallyHidden } from '@client/app/utils/a11yStyles';
import { isCallActivePhase, useConversationalVoiceStore } from './useConversationalVoice';
import { HOLD_CREDITS, useStartVoiceCall } from './useStartVoiceCall';
import { toolbarIconSx } from '@client/app/components/Session/toolbarIconSx';

// Same pricing POST /api/voice/v2/sessions reserves against and /end bills pro rata per second,
// so the hint cannot drift from what a call costs.
const CREDITS_PER_MINUTE = estimateElevenLabsConversationalCost(60).creditsToReserve;
const VOICE_COST_HINT = `About ${CREDITS_PER_MINUTE.toLocaleString('en-US')} credits/min, billed by the second`;
const VOICE_HOLD_HINT = `Voice calls need ${HOLD_CREDITS.toLocaleString('en-US')} credits to start. Unused credits are refunded.`;
const START_LABEL = 'Voice (v2 \u2014 any model)';

/** The start control for Voice v2; once a call is up, VoiceCallBar takes over the composer row. */
const VoiceStartButton: React.FC<{ hint: string; onClick: () => void }> = ({ hint, onClick }) => {
  const costHintId = useId();
  const title = (
    <Box>
      {START_LABEL}
      <Typography level="body-xs" textColor="inherit" data-testid="conversational-voice-cost-hint">
        {hint}
      </Typography>
    </Box>
  );

  return (
    // describeChild: with a node title Joy would otherwise point aria-labelledby at the tooltip while
    // open, so the hint was announced as part of the name and again as the description.
    <Tooltip title={title} placement="top" describeChild>
      <IconButton
        size="sm"
        variant="outlined"
        color="neutral"
        onClick={onClick}
        data-testid="conversational-voice-btn"
        aria-label={START_LABEL}
        aria-describedby={costHintId}
      >
        <GraphicEq sx={toolbarIconSx()} />
        <Box component="span" id={costHintId} sx={visuallyHidden}>
          {hint}
        </Box>
      </IconButton>
    </Tooltip>
  );
};

export interface ConversationalVoiceButtonProps {
  currentSessionId: string | null;
  reasoningModelId?: string;
}

/**
 * Single toolbar control for Voice v2 - no modal. Click to start a call; while a call is up it
 * renders nothing (VoiceCallBar owns the controls; the toolbar toasts errors, useCallErrorToast).
 * The conversation itself renders in the notebook (ChatCompletionProcess streams each turn as a
 * quest), so there's no separate UI surface to show.
 *
 * Call state lives in a module-level Zustand store, so it survives the route
 * remount when a new session redirects /new -> /notebooks/$id - the button on
 * the destination route reads and controls the same live call.
 */
const ConversationalVoiceButton: React.FC<ConversationalVoiceButtonProps> = ({
  currentSessionId,
  reasoningModelId,
}) => {
  const enabled = useGetSettingsValue('voiceV2Enabled');
  const phase = useConversationalVoiceStore(s => s.phase);
  const { needsCredits, startCall, creditsModal } = useStartVoiceCall(currentSessionId, reasoningModelId);
  const hint = needsCredits ? VOICE_HOLD_HINT : VOICE_COST_HINT;

  if (!enabled) return null;

  return (
    <>
      {!isCallActivePhase(phase) && <VoiceStartButton hint={hint} onClick={startCall} />}
      {creditsModal}
    </>
  );
};

export default ConversationalVoiceButton;
