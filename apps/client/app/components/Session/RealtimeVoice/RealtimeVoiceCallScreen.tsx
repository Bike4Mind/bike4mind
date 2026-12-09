import { Box, Button, CircularProgress, IconButton, Modal, ModalDialog, Tooltip, Typography } from '@mui/joy';
import CallEnd from '@mui/icons-material/CallEnd';
import ChatBubbleOutline from '@mui/icons-material/ChatBubbleOutline';
import GraphicEq from '@mui/icons-material/GraphicEq';
import Mic from '@mui/icons-material/Mic';
import MicOff from '@mui/icons-material/MicOff';
import React, { useCallback } from 'react';
import type { Mode } from '@elevenlabs/client';
import { RealtimeVoiceOrb } from './RealtimeVoiceOrb';
import { getRealtimeCallVolume, useRealtimeVoiceStore, type RealtimeVoicePhase } from './useRealtimeVoice';

const statusLabel = (phase: RealtimeVoicePhase, mode: Mode | null, muted: boolean) => {
  if (phase !== 'connected') return '';
  if (mode === 'speaking') return 'Speaking';
  return muted ? 'Muted' : 'Listening';
};

/** The pill in the middle of the orb: a dark round icon and a label on a light capsule. */
const OrbPill: React.FC<{ label: string; busy?: boolean; onClick?: () => void; testId: string }> = ({
  label,
  busy = false,
  onClick,
  testId,
}) => (
  <Box
    component={onClick ? 'button' : 'div'}
    type={onClick ? 'button' : undefined}
    onClick={onClick}
    data-testid={testId}
    sx={{
      display: 'flex',
      alignItems: 'center',
      gap: 1,
      py: 0.75,
      pl: 0.75,
      pr: 2,
      border: 0,
      borderRadius: '999px',
      // Fixed light capsule in both themes: it sits on the orb, not on the page.
      backgroundColor: 'rgba(255, 255, 255, 0.82)',
      color: '#111',
      backdropFilter: 'blur(8px)',
      font: 'inherit',
      fontSize: 'var(--joy-fontSize-md)',
      cursor: onClick ? 'pointer' : 'default',
      '&:hover': onClick ? { backgroundColor: 'rgba(255, 255, 255, 0.94)' } : undefined,
      '&:focus-visible': { outline: '2px solid #111', outlineOffset: '2px' },
    }}
  >
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 36,
        height: 36,
        borderRadius: '50%',
        backgroundColor: '#111',
        color: '#fff',
      }}
    >
      {busy ? (
        <CircularProgress size="sm" sx={{ '--CircularProgress-size': '20px', color: '#fff' }} />
      ) : (
        <GraphicEq sx={{ fontSize: 20 }} />
      )}
    </Box>
    {label}
  </Box>
);

export interface RealtimeVoiceCallScreenProps {
  /** Starts another call after one failed. */
  onCallAgain: () => void;
}

/**
 * Full-screen call view for realtime voice: the orb, and under it the state of the call and its
 * controls. Closing it by any route hangs up.
 */
const RealtimeVoiceCallScreen: React.FC<RealtimeVoiceCallScreenProps> = ({ onCallAgain }) => {
  const open = useRealtimeVoiceStore(s => s.open);
  const phase = useRealtimeVoiceStore(s => s.phase);
  const mode = useRealtimeVoiceStore(s => s.mode);
  const muted = useRealtimeVoiceStore(s => s.muted);
  const errorMessage = useRealtimeVoiceStore(s => s.errorMessage);
  const end = useRealtimeVoiceStore(s => s.end);
  const toggleMute = useRealtimeVoiceStore(s => s.toggleMute);

  const connected = phase === 'connected';
  const getLevel = useCallback(() => getRealtimeCallVolume(mode === 'speaking' ? 'output' : 'input'), [mode]);

  return (
    <Modal open={open} onClose={end}>
      <ModalDialog
        layout="fullscreen"
        aria-label="Voice call"
        data-testid="realtime-voice-call-screen"
        sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3 }}
      >
        <Button
          variant="outlined"
          color="neutral"
          startDecorator={<ChatBubbleOutline />}
          onClick={end}
          data-testid="realtime-voice-back-btn"
          sx={{ position: 'absolute', top: 16, right: 16, borderRadius: 'lg' }}
        >
          Back to chat
        </Button>

        <RealtimeVoiceOrb getLevel={getLevel} live={connected}>
          {phase === 'connecting' && <OrbPill label={'Connecting\u2026'} busy testId="realtime-voice-connecting" />}
          {phase === 'error' && <OrbPill label="Call again" onClick={onCallAgain} testId="realtime-voice-retry-btn" />}
        </RealtimeVoiceOrb>

        <Box sx={{ minHeight: 96, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5 }}>
          <Typography level="body-md" aria-live="polite" data-testid="realtime-voice-status">
            {phase === 'error' ? errorMessage : statusLabel(phase, mode, muted)}
          </Typography>
          {connected && (
            <Box sx={{ display: 'flex', gap: 2 }}>
              <Tooltip title={muted ? 'Unmute microphone' : 'Mute microphone'}>
                <IconButton
                  size="lg"
                  variant={muted ? 'solid' : 'outlined'}
                  color="neutral"
                  onClick={toggleMute}
                  aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                  aria-pressed={muted}
                  data-testid="realtime-voice-mute-btn"
                  sx={{ borderRadius: '50%' }}
                >
                  {muted ? <MicOff /> : <Mic />}
                </IconButton>
              </Tooltip>
              <Tooltip title="End call">
                <IconButton
                  size="lg"
                  variant="solid"
                  color="danger"
                  onClick={end}
                  aria-label="End call"
                  data-testid="realtime-voice-end-btn"
                  sx={{ borderRadius: '50%' }}
                >
                  <CallEnd />
                </IconButton>
              </Tooltip>
            </Box>
          )}
        </Box>
      </ModalDialog>
    </Modal>
  );
};

export default RealtimeVoiceCallScreen;
