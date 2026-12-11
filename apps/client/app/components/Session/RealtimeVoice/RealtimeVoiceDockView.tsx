import React, { useEffect, useState } from 'react';
import { styled } from '@mui/system';
import { useTheme } from '@mui/joy/styles';
import CallEnd from '@mui/icons-material/CallEnd';
import Close from '@mui/icons-material/Close';
import GraphicEq from '@mui/icons-material/GraphicEq';
import Mic from '@mui/icons-material/Mic';
import MicOff from '@mui/icons-material/MicOff';
import SettingsOutlined from '@mui/icons-material/SettingsOutlined';
import VolumeOff from '@mui/icons-material/VolumeOff';
import VolumeUp from '@mui/icons-material/VolumeUp';
import type { RealtimeVoiceOption } from './realtimeVoices';
import { RealtimeVoiceGlow, type GlowState } from './RealtimeVoiceGlow';
import { RealtimeVoiceSheet } from './RealtimeVoiceSheet';

/** How long the closing transition runs; the dock may unmount after it. */
export const DOCK_EXIT_MS = 300;
// The controls appear where the start button was; the second tap of a double tap must not land on them.
export const CONTROLS_ARM_MS = 450;
const SPRING = 'cubic-bezier(.32, .72, 0, 1)';
const OPEN = '[data-open="true"] &';
const REDUCED = '@media (prefers-reduced-motion: reduce)';

// Everything animates opacity, transform or filter only, so the opening stays on the compositor
// while the main thread is busy connecting the call.
const Root = styled('div')({
  // Joy colors icons from the theme unless told to follow the text; here each control sets its own.
  '--Icon-color': 'currentColor',
  '--dock-fg': '#fff',
  '--dock-dim': 'rgba(255, 255, 255, .58)',
  '--dock-glass': 'rgba(14, 16, 22, .5)',
  '--dock-solid': '#14161c',
  '--dock-edge': 'rgba(255, 255, 255, .1)',
  '--dock-btn': 'rgba(255, 255, 255, .1)',
  '--dock-on-bg': '#fff',
  '--dock-on-fg': '#0b0c10',
  '--dock-shadow': 'rgba(0, 0, 0, .3)',
  '--dock-glow': 1,
  '--dock-caller': 'oklch(0.76 0.13 250)',
  '--dock-agent': 'oklch(0.8 0.12 192)',
  '--dock-alert': 'oklch(0.72 0.17 25)',
  '&[data-mode="light"]': {
    '--dock-fg': '#14161a',
    '--dock-dim': 'rgba(20, 22, 26, .58)',
    '--dock-glass': 'rgba(255, 255, 255, .7)',
    '--dock-solid': '#fff',
    '--dock-edge': 'rgba(20, 22, 26, .08)',
    '--dock-btn': 'rgba(20, 22, 26, .07)',
    '--dock-on-bg': '#14161a',
    '--dock-on-fg': '#fff',
    '--dock-shadow': 'rgba(20, 30, 60, .14)',
    '--dock-glow': 0.8,
    '--dock-caller': 'oklch(0.5 0.17 255)',
    '--dock-agent': 'oklch(0.5 0.1 195)',
    '--dock-alert': 'oklch(0.55 0.2 25)',
  },
  position: 'fixed',
  left: 0,
  right: 0,
  bottom: 0,
  // Over the page, under drawers, menus and modals.
  zIndex: 10,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: 10,
  paddingBottom: 'max(14px, calc(env(safe-area-inset-bottom) + 8px))',
  color: 'var(--dock-fg)',
  pointerEvents: 'none',
  userSelect: 'none',
  WebkitUserSelect: 'none',
});

// The dock is a little taller than the composer it replaces; this keeps the chat from showing through it.
const Backdrop = styled('div')({
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: 0,
  top: -48,
  // The composer's own color, so the bottom edge (and Safari's bar, which takes it from there) does not change.
  background: 'linear-gradient(to top, var(--joy-palette-background-panel) 45%, transparent)',
  opacity: 0,
  transition: 'opacity 240ms ease',
  [OPEN]: { opacity: 1, transition: 'opacity 420ms ease' },
});

const GlowClip = styled('div')({
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: 0,
  height: 340,
  overflow: 'hidden',
  // Fades out toward the bottom edge: the browser bar below is a flat color, and light running
  // into it reads as a seam. The glow seems to come from behind the pill instead.
  maskImage: 'linear-gradient(to top, transparent 0, #000 80px)',
  WebkitMaskImage: 'linear-gradient(to top, transparent 0, #000 80px)',
});

// Keeps the last pixels at the bottom edge the composer's color, so the glow does not tint the browser bar.
const EdgeBand = styled('div')({
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: 0,
  height: 12,
  background: 'linear-gradient(to top, var(--joy-palette-background-panel) 5px, transparent)',
  opacity: 0,
  transition: 'opacity 240ms ease',
  [OPEN]: { opacity: 1, transition: 'opacity 420ms ease' },
});

const GlowLift = styled('div')({
  position: 'absolute',
  inset: 0,
  opacity: 0,
  transformOrigin: '50% 100%',
  transform: 'translate3d(0, 30px, 0) scale(1, .7)',
  transition: 'opacity 200ms ease, transform 300ms ease',
  [OPEN]: {
    opacity: 'var(--dock-glow)',
    // Raised so the brightest part sits behind the pill, above the faded bottom edge.
    transform: 'translate3d(0, -40px, 0)',
    transition: `opacity 700ms ease 100ms, transform 900ms ${SPRING} 80ms`,
  },
  [REDUCED]: { transform: 'translate3d(0, -40px, 0)' },
});

const glass = {
  background: 'var(--dock-glass)',
  backdropFilter: 'blur(24px) saturate(1.4)',
  WebkitBackdropFilter: 'blur(24px) saturate(1.4)',
  border: '1px solid var(--dock-edge)',
} as const;

const Row = styled('div')({ position: 'relative', width: '100%', display: 'flex', justifyContent: 'center' });

const PILL_HEIGHT = 72;
const TAB_HEIGHT = 30;
const FILLET = 14;

// The timer tab and the pill are one opaque shape: glass would double up where the two overlap.
// The edge and shadow are drop-shadows on the union, so they trace the joined outline.
const Fused = styled('div')({
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  filter: 'drop-shadow(0 0 .5px var(--dock-edge)) drop-shadow(0 10px 30px var(--dock-shadow))',
  opacity: 0,
  transform: 'translate3d(0, 22px, 0) scale(.86)',
  transition: 'opacity 150ms ease, transform 240ms ease',
  [OPEN]: {
    opacity: 1,
    transform: 'none',
    transition: `opacity 340ms ease 70ms, transform 640ms ${SPRING} 70ms`,
  },
  [REDUCED]: { transform: 'none' },
});

// Sits behind the pill and slides up out of it once the dock is open.
const Tab = styled('div')({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  height: TAB_HEIGHT,
  padding: '2px 14px 0',
  marginBottom: -1,
  borderRadius: `${TAB_HEIGHT / 2}px ${TAB_HEIGHT / 2}px 0 0`,
  background: 'var(--dock-solid)',
  fontSize: 13,
  fontVariantNumeric: 'tabular-nums',
  letterSpacing: '.02em',
  color: 'var(--dock-dim)',
  transform: `translate3d(0, ${TAB_HEIGHT}px, 0)`,
  transition: 'transform 200ms ease',
  [OPEN]: { transform: 'none', transition: `transform 560ms ${SPRING} 260ms` },
  [REDUCED]: { transform: 'none' },
  // Concave corners where the tab meets the pill's flat top.
  '&::before, &::after': {
    content: '""',
    position: 'absolute',
    bottom: 0,
    width: FILLET,
    height: FILLET,
  },
  '&::before': {
    left: -FILLET,
    background: `radial-gradient(circle at 0 0, transparent ${FILLET - 0.5}px, var(--dock-solid) ${FILLET}px)`,
  },
  '&::after': {
    right: -FILLET,
    background: `radial-gradient(circle at 100% 0, transparent ${FILLET - 0.5}px, var(--dock-solid) ${FILLET}px)`,
  },
});

const StateDot = styled('span')({
  width: 7,
  height: 7,
  borderRadius: '50%',
  background: 'var(--dot)',
  boxShadow: '0 0 8px var(--dot)',
  transition: 'background-color .4s ease, box-shadow .4s ease',
  '--dot': 'var(--dock-dim)',
  '[data-state="listening"] &': { '--dot': 'var(--dock-caller)' },
  '[data-state="speaking"] &': { '--dot': 'var(--dock-agent)' },
  '[data-state="dropped"] &': { '--dot': 'var(--dock-alert)' },
});

const SettingsButton = styled('button')({
  ...glass,
  position: 'absolute',
  right: 16,
  bottom: (PILL_HEIGHT - 40) / 2,
  width: 40,
  height: 40,
  borderRadius: '50%',
  padding: 0,
  display: 'grid',
  placeItems: 'center',
  color: 'inherit',
  cursor: 'pointer',
  pointerEvents: 'auto',
  WebkitTapHighlightColor: 'transparent',
  opacity: 0,
  transform: 'translate3d(0, 16px, 0) scale(.8)',
  transition: 'opacity 150ms ease, transform 240ms ease',
  [OPEN]: {
    opacity: 1,
    transform: 'none',
    transition: `opacity 340ms ease 160ms, transform 600ms ${SPRING} 160ms`,
  },
  '&:active': { transform: 'scale(.9)' },
  '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: 2 },
  [REDUCED]: { transform: 'none' },
});

const Pill = styled('div')({
  position: 'relative',
  display: 'grid',
  alignItems: 'center',
  justifyItems: 'center',
  height: PILL_HEIGHT,
  boxSizing: 'border-box',
  padding: 8,
  borderRadius: PILL_HEIGHT / 2,
  background: 'var(--dock-solid)',
});

const Group = styled('div')({
  gridArea: '1 / 1',
  display: 'flex',
  alignItems: 'center',
  gap: 12,
  opacity: 0,
  transform: 'scale(.92)',
  visibility: 'hidden',
  transition: `opacity .22s ease, transform .3s ${SPRING}, visibility 0s linear .22s`,
  '&[data-on="true"]': {
    opacity: 1,
    transform: 'none',
    visibility: 'visible',
    transition: `opacity .3s ease .1s, transform .46s ${SPRING} .1s, visibility 0s`,
  },
});

const controlBase = {
  height: 56,
  border: 0,
  padding: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: 'inherit',
  font: 'inherit',
  cursor: 'pointer',
  WebkitTapHighlightColor: 'transparent',
  transition: `background-color .28s ease, color .28s ease, opacity .3s ease, transform .22s ${SPRING}`,
  '&:active': { transform: 'scale(.92)' },
  '&:disabled': { opacity: 0.38, cursor: 'default' },
  '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: 2 },
} as const;

const RoundControl = styled('button')({
  ...controlBase,
  width: 56,
  borderRadius: '50%',
  background: 'var(--dock-btn)',
  '&[aria-pressed="true"]': { background: 'var(--dock-on-bg)', color: 'var(--dock-on-fg)' },
});

const WideControl = styled('button')({
  ...controlBase,
  gap: 8,
  padding: '0 26px 0 22px',
  borderRadius: 28,
  fontSize: 16,
  fontWeight: 600,
  letterSpacing: '-0.01em',
  color: '#fff',
  background: 'oklch(0.63 0.2 25)',
  '&[data-tone="plain"]': { background: 'var(--dock-on-bg)', color: 'var(--dock-on-fg)' },
});

export interface RealtimeVoiceDockVoiceProps {
  options: readonly RealtimeVoiceOption[];
  selectedId: string | null;
  /** The voice of the call in progress; undefined when none is. */
  callVoiceId?: string | null;
  onSelect: (id: string | null) => void;
  onSamplePlaying?: (playing: boolean) => void;
}

export interface RealtimeVoiceDockViewProps {
  /** False plays the closing transition; unmount the view DOCK_EXIT_MS later. */
  visible: boolean;
  state: GlowState;
  micMuted: boolean;
  agentMuted: boolean;
  /** How long the call has lasted, e.g. "02:14". */
  elapsed: string;
  onToggleMic: () => void;
  onToggleAgent: () => void;
  onEnd: () => void;
  onCallAgain: () => void;
  onDismiss: () => void;
  /** Present when the caller may pick the voice; adds the settings button and its sheet. */
  voice?: RealtimeVoiceDockVoiceProps;
}

/** A call's controls on a phone, standing where the composer was. Stateless about the call, so any state can be previewed. */
export function RealtimeVoiceDockView({
  visible,
  state,
  micMuted,
  agentMuted,
  elapsed,
  onToggleMic,
  onToggleAgent,
  onEnd,
  onCallAgain,
  onDismiss,
  voice,
}: RealtimeVoiceDockViewProps) {
  const mode = useTheme().palette.mode;
  const [sheetOpen, setSheetOpen] = useState(false);
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!visible) {
      setArmed(false);
      setSheetOpen(false);
      return;
    }
    const timer = setTimeout(() => setArmed(true), CONTROLS_ARM_MS);
    return () => clearTimeout(timer);
  }, [visible]);

  const connecting = state === 'connecting';
  const dropped = state === 'dropped';

  return (
    <>
      <Root
        role="group"
        aria-label="Voice call"
        data-testid="realtime-voice-dock"
        data-open={visible}
        data-state={state}
        data-mode={mode}
      >
        <Backdrop />
        <GlowClip>
          <GlowLift>
            <RealtimeVoiceGlow state={state} agentMuted={agentMuted} />
          </GlowLift>
        </GlowClip>
        <Row>
          <Fused>
            <Tab data-testid="realtime-voice-dock-timer" role="timer" aria-label={`Call time ${elapsed}`}>
              <StateDot />
              {elapsed}
            </Tab>
            <Pill data-testid="realtime-voice-dock-controls" style={{ pointerEvents: armed ? 'auto' : 'none' }}>
              <Group data-on={!dropped} aria-hidden={dropped}>
                <RoundControl
                  type="button"
                  aria-label={micMuted ? 'Unmute microphone' : 'Mute microphone'}
                  aria-pressed={micMuted}
                  disabled={connecting}
                  tabIndex={dropped ? -1 : 0}
                  data-testid="realtime-voice-dock-mic-btn"
                  onClick={onToggleMic}
                >
                  {micMuted ? <MicOff sx={{ fontSize: 24 }} /> : <Mic sx={{ fontSize: 24 }} />}
                </RoundControl>
                <WideControl
                  type="button"
                  aria-label={connecting ? 'Cancel' : 'End call'}
                  tabIndex={dropped ? -1 : 0}
                  data-testid="realtime-voice-dock-end-btn"
                  onClick={onEnd}
                >
                  <CallEnd sx={{ fontSize: 22 }} />
                  End
                </WideControl>
                <RoundControl
                  type="button"
                  aria-label={agentMuted ? 'Unmute voice replies' : 'Mute voice replies'}
                  aria-pressed={agentMuted}
                  disabled={connecting}
                  tabIndex={dropped ? -1 : 0}
                  data-testid="realtime-voice-dock-agent-btn"
                  onClick={onToggleAgent}
                >
                  {agentMuted ? <VolumeOff sx={{ fontSize: 24 }} /> : <VolumeUp sx={{ fontSize: 24 }} />}
                </RoundControl>
              </Group>
              <Group data-on={dropped} aria-hidden={!dropped}>
                <WideControl
                  type="button"
                  data-tone="plain"
                  tabIndex={dropped ? 0 : -1}
                  data-testid="realtime-voice-dock-again-btn"
                  onClick={onCallAgain}
                >
                  <GraphicEq sx={{ fontSize: 22 }} />
                  Call again
                </WideControl>
                <RoundControl
                  type="button"
                  aria-label="Close"
                  tabIndex={dropped ? 0 : -1}
                  data-testid="realtime-voice-dock-dismiss-btn"
                  onClick={onDismiss}
                >
                  <Close sx={{ fontSize: 24 }} />
                </RoundControl>
              </Group>
            </Pill>
          </Fused>
          {voice && (
            <SettingsButton
              type="button"
              aria-label="Voice settings"
              aria-expanded={sheetOpen}
              data-testid="realtime-voice-dock-settings-btn"
              style={{ pointerEvents: armed ? 'auto' : 'none' }}
              onClick={() => setSheetOpen(true)}
            >
              <SettingsOutlined sx={{ fontSize: 21 }} />
            </SettingsButton>
          )}
        </Row>
        <EdgeBand />
      </Root>
      {voice && (
        <RealtimeVoiceSheet
          open={sheetOpen}
          voices={voice.options}
          selectedId={voice.selectedId}
          callVoiceId={voice.callVoiceId}
          onSelect={voice.onSelect}
          onClose={() => setSheetOpen(false)}
          onSamplePlaying={voice.onSamplePlaying}
        />
      )}
    </>
  );
}
