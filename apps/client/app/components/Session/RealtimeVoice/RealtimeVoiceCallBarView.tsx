import React, { useEffect, useRef, useState } from 'react';
import { Box, Button, IconButton } from '@mui/joy';
import { keyframes } from '@mui/system';
import ArrowUpward from '@mui/icons-material/ArrowUpward';
import CallEnd from '@mui/icons-material/CallEnd';
import Close from '@mui/icons-material/Close';
import GraphicEq from '@mui/icons-material/GraphicEq';
import Mic from '@mui/icons-material/Mic';
import MicOff from '@mui/icons-material/MicOff';
import { toolbarIconSx } from '@client/app/components/Session/toolbarIconSx';
import type { CallBarKind, LiveState } from './callBarState';
import { RealtimeVoiceBarOrb } from './RealtimeVoiceBarOrb';

// Send turns back into End under the pointer once the text is sent; a second click must not hang up.
export const END_REARM_MS = 600;

export interface RealtimeVoiceCallBarViewProps {
  kind: CallBarKind;
  liveState: LiveState;
  elapsed: string;
  isMuted: boolean;
  hasText: boolean;
  onToggleMute: () => void;
  onEnd: () => void;
  onSend: () => void;
  onCallAgain: () => void;
  onDismiss: () => void;
  isMobile?: boolean;
}

const LISTENING = 'oklch(0.74 0.14 248)';
const SPEAKING = 'oklch(0.8 0.12 192)';
const ALERT = '#f87171';

const shimmer = keyframes`
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
`;

const LIVE_LABELS: Record<LiveState, string> = {
  listening: 'Listening',
  speaking: 'Speaking',
  muted: 'Muted',
};

function getLabel(kind: CallBarKind, liveState: LiveState): string {
  if (kind === 'connecting') return 'Connecting\u2026';
  if (kind === 'dropped') return 'Call dropped';
  return LIVE_LABELS[liveState];
}

function getElapsedText(kind: CallBarKind, elapsed: string): string | null {
  if (kind === 'connecting') return null;
  if (kind === 'dropped') return elapsed ? `Disconnected after ${elapsed}` : 'Disconnected';
  return elapsed;
}

function getLabelColor(kind: CallBarKind, liveState: LiveState): string | undefined {
  if (kind === 'dropped') return ALERT;
  if (kind !== 'live') return undefined;
  if (liveState === 'listening') return LISTENING;
  if (liveState === 'speaking') return SPEAKING;
  return ALERT;
}

/** The call's row in the composer, in place of the toolbar actions. Stateless, so any state can be previewed. */
export function RealtimeVoiceCallBarView({
  kind,
  liveState,
  elapsed,
  isMuted,
  hasText,
  onToggleMute,
  onEnd,
  onSend,
  onCallAgain,
  onDismiss,
  isMobile = false,
}: RealtimeVoiceCallBarViewProps) {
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

  const label = getLabel(kind, liveState);
  const elapsedText = getElapsedText(kind, elapsed);
  const labelColor = getLabelColor(kind, liveState);
  const showSend = kind === 'live' && hasText;

  const labelSx =
    kind === 'connecting'
      ? {
          color: 'transparent',
          backgroundImage:
            'linear-gradient(90deg, var(--joy-palette-text-secondary) 30%, var(--joy-palette-text-primary) 50%, var(--joy-palette-text-secondary) 70%)',
          backgroundSize: '200% 100%',
          backgroundClip: 'text',
          WebkitBackgroundClip: 'text',
          animation: `${shimmer} 2s linear infinite`,
          '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
        }
      : { color: labelColor ?? 'var(--joy-palette-text-secondary)' };

  return (
    <Box
      data-testid="realtime-voice-call-bar"
      data-kind={kind}
      sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}
    >
      <RealtimeVoiceBarOrb state={kind === 'live' ? liveState : kind} size={24} />
      <Box sx={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', minWidth: 0, flex: 1 }}>
        <Box
          data-testid="realtime-voice-call-state"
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
            data-testid="realtime-voice-call-elapsed"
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
            data-testid="realtime-voice-call-again-btn"
            variant="outlined"
            color="neutral"
            size="sm"
            startDecorator={<GraphicEq />}
            onClick={onCallAgain}
          >
            Call again
          </Button>
          <IconButton
            data-testid="realtime-voice-call-dismiss-btn"
            aria-label="Dismiss"
            variant="outlined"
            color="neutral"
            size="sm"
            onClick={onDismiss}
          >
            <Close sx={{ fontSize: 18 }} />
          </IconButton>
        </>
      ) : (
        <Box
          data-testid="realtime-voice-call-actions"
          sx={{ display: 'flex', alignItems: 'center', gap: isMobile ? '12px' : 1 }}
        >
          <IconButton
            data-testid="realtime-voice-call-mute-btn"
            aria-label={isMuted ? 'Unmute' : 'Mute'}
            aria-pressed={isMuted}
            variant={isMuted ? 'soft' : 'outlined'}
            color={isMuted ? 'danger' : 'neutral'}
            disabled={kind === 'connecting'}
            size="sm"
            // Joy drops the outline on a disabled button; keep it so the button does not change shape on connect.
            sx={{ '&.Mui-disabled': { borderColor: 'neutral.outlinedBorder' } }}
            onClick={onToggleMute}
          >
            {isMuted ? <MicOff sx={{ fontSize: 18 }} /> : <Mic sx={{ ...toolbarIconSx(), fontSize: 18 }} />}
          </IconButton>
          {showSend ? (
            <IconButton
              data-testid="realtime-voice-call-send-btn"
              aria-label="Send into the call"
              variant="solid"
              color="primary"
              size="sm"
              onClick={onSend}
            >
              <ArrowUpward sx={{ fontSize: 18 }} />
            </IconButton>
          ) : (
            <IconButton
              data-testid="realtime-voice-call-end-btn"
              aria-label={kind === 'connecting' ? 'Cancel' : 'End call'}
              variant="solid"
              color="danger"
              size="sm"
              onClick={() => {
                if (!(kind === 'live' && rearming)) onEnd();
              }}
            >
              <CallEnd sx={{ fontSize: 18 }} />
            </IconButton>
          )}
        </Box>
      )}
    </Box>
  );
}
