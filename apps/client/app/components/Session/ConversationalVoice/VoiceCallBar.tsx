import React, { useEffect, useRef, useState } from 'react';
import { Box, Button, IconButton, Tooltip } from '@mui/joy';
import { keyframes } from '@mui/system';
import ArrowUpward from '@mui/icons-material/ArrowUpward';
import CallEnd from '@mui/icons-material/CallEnd';
import Close from '@mui/icons-material/Close';
import GraphicEq from '@mui/icons-material/GraphicEq';
import Mic from '@mui/icons-material/Mic';
import MicOff from '@mui/icons-material/MicOff';
import type { CallBarKind, LiveState } from './callBarState';
import { VoiceOrb, type OrbState } from './VoiceOrb';

export const END_REARM_MS = 600;

export interface VoiceCallBarProps {
  kind: CallBarKind;
  liveState: LiveState;
  elapsed: string;
  modelName: string | null;
  isMuted: boolean;
  hasText: boolean;
  compact: boolean;
  onToggleMute: () => void;
  onEnd: () => void;
  onSend: () => void;
  onCallAgain: () => void;
  onDismiss: () => void;
}

const LISTENING = 'oklch(0.74 0.14 248)';
const SPEAKING = 'oklch(0.8 0.12 192)';
const RECONNECTING = 'oklch(0.8 0.14 75)';
const ALERT = '#f87171';

const shimmer = keyframes`
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
`;

const LIVE_LABELS: Record<LiveState, string> = {
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
  muted: 'Muted',
};

function getLabel(kind: CallBarKind, liveState: LiveState): string {
  switch (kind) {
    case 'connecting':
      return 'Connecting\u2026';
    case 'reconnecting':
      return 'Reconnecting\u2026';
    case 'dropped':
      return 'Call dropped';
    default:
      return LIVE_LABELS[liveState];
  }
}

function getElapsedText(kind: CallBarKind, elapsed: string, compact: boolean): string | null {
  switch (kind) {
    case 'connecting':
      return null;
    case 'reconnecting':
      if (compact) return elapsed;
      return elapsed ? `${elapsed} \u00b7 connection lost` : 'connection lost';
    case 'dropped':
      return elapsed ? `Couldn't reconnect after ${elapsed}` : "Couldn't reconnect";
    default:
      return elapsed;
  }
}

function getLabelColor(kind: CallBarKind, liveState: LiveState): string | undefined {
  if (kind === 'dropped') return ALERT;
  if (kind === 'reconnecting') return RECONNECTING;
  if (kind !== 'live') return undefined;
  switch (liveState) {
    case 'listening':
      return LISTENING;
    case 'speaking':
      return SPEAKING;
    case 'muted':
      return ALERT;
    default:
      return undefined;
  }
}

function getRing(kind: CallBarKind, liveState: LiveState): string {
  if (kind !== 'live') return 'none';
  if (liveState === 'listening') return '0 0 0 4px oklch(0.74 0.14 248 / 0.14)';
  if (liveState === 'speaking') return '0 0 0 4px oklch(0.8 0.12 192 / 0.12)';
  return 'none';
}

export function VoiceCallBar({
  kind,
  liveState,
  elapsed,
  modelName,
  isMuted,
  hasText,
  compact,
  onToggleMute,
  onEnd,
  onSend,
  onCallAgain,
  onDismiss,
}: VoiceCallBarProps) {
  const [rearming, setRearming] = useState(false);
  const prevHasText = useRef(hasText);

  useEffect(() => {
    const swappedBack = prevHasText.current && !hasText;
    prevHasText.current = hasText;
    if (!swappedBack) return;
    setRearming(true);
    const timer = setTimeout(() => setRearming(false), END_REARM_MS);
    return () => {
      clearTimeout(timer);
      setRearming(false);
    };
  }, [hasText]);

  const orbState: OrbState = kind === 'live' ? liveState : kind;
  const label = getLabel(kind, liveState);
  const elapsedText = getElapsedText(kind, elapsed, compact);
  const labelColor = getLabelColor(kind, liveState);
  const shimmering = kind === 'connecting' || kind === 'reconnecting';
  const showSend = kind === 'live' && hasText;
  const orb = <VoiceOrb state={orbState} size={24} />;

  const labelSx = shimmering
    ? {
        color: 'transparent',
        backgroundImage: `linear-gradient(90deg, ${
          kind === 'reconnecting' ? RECONNECTING : 'var(--joy-palette-text-secondary)'
        } 30%, var(--joy-palette-text-primary) 50%, ${
          kind === 'reconnecting' ? RECONNECTING : 'var(--joy-palette-text-secondary)'
        } 70%)`,
        backgroundSize: '200% 100%',
        backgroundClip: 'text',
        WebkitBackgroundClip: 'text',
        animation: `${shimmer} 2s linear infinite`,
        '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
      }
    : { color: labelColor ?? 'var(--joy-palette-text-secondary)' };

  return (
    <Box
      data-testid="voice-call-bar"
      data-kind={kind}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        minWidth: 0,
        borderRadius: 'lg',
        boxShadow: getRing(kind, liveState),
      }}
    >
      {modelName ? (
        <Tooltip title={`Voice call with ${modelName}`}>
          <Box sx={{ display: 'flex' }}>{orb}</Box>
        </Tooltip>
      ) : (
        orb
      )}
      <Box sx={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', minWidth: 0, flex: 1 }}>
        <Box
          data-testid="voice-call-state"
          sx={{
            fontWeight: 600,
            fontSize: 13,
            lineHeight: 1.25,
            whiteSpace: 'nowrap',
            alignSelf: 'flex-start',
            ...labelSx,
          }}
        >
          {label}
        </Box>
        {elapsedText !== null && (
          <Box
            data-testid="voice-call-elapsed"
            sx={{
              fontSize: 12,
              lineHeight: 1.25,
              fontVariantNumeric: 'tabular-nums',
              color: 'text.tertiary',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {elapsedText}
          </Box>
        )}
      </Box>
      {kind === 'dropped' ? (
        <>
          <Button
            data-testid="voice-call-again-btn"
            variant="outlined"
            color="neutral"
            size="sm"
            startDecorator={<GraphicEq />}
            onClick={onCallAgain}
          >
            Call again
          </Button>
          <IconButton
            data-testid="voice-call-dismiss-btn"
            aria-label="Dismiss"
            variant="outlined"
            color="neutral"
            sx={{ width: 36, height: 36 }}
            onClick={onDismiss}
          >
            <Close />
          </IconButton>
        </>
      ) : (
        <>
          <IconButton
            data-testid="voice-call-mute-btn"
            aria-label={isMuted ? 'Unmute' : 'Mute'}
            aria-pressed={isMuted}
            variant={isMuted ? 'soft' : 'outlined'}
            color={isMuted ? 'danger' : 'neutral'}
            disabled={kind === 'connecting'}
            sx={{ width: 36, height: 36 }}
            onClick={onToggleMute}
          >
            {isMuted ? <MicOff /> : <Mic />}
          </IconButton>
          {showSend ? (
            <IconButton
              data-testid="voice-call-send-btn"
              aria-label="Send into the call"
              variant="solid"
              color="primary"
              sx={{ width: 36, height: 36 }}
              onClick={onSend}
            >
              <ArrowUpward />
            </IconButton>
          ) : (
            <IconButton
              data-testid="voice-call-end-btn"
              aria-label={
                kind === 'connecting' ? 'Cancel' : kind === 'reconnecting' ? 'Give up and end the call' : 'End call'
              }
              variant="solid"
              color="danger"
              sx={{ width: 36, height: 36 }}
              onClick={() => {
                if (!(kind === 'live' && rearming)) onEnd();
              }}
            >
              <CallEnd />
            </IconButton>
          )}
        </>
      )}
    </Box>
  );
}
