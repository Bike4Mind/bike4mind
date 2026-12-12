import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { keyframes, styled } from '@mui/system';
import { useTheme } from '@mui/joy/styles';
import Close from '@mui/icons-material/Close';
import type { RealtimeVoiceOption } from './realtimeVoices';
import { usePresence } from './usePresence';

const CARD = 162;
const GAP = 18;
const STEP = CARD + GAP;
const EXIT_MS = 320;
// A drag this far down, in px, closes the sheet on release.
const DISMISS_DRAG = 90;
const SETTLE_MS = 160;
const SPRING = 'cubic-bezier(.32, .72, 0, 1)';

const pulse = keyframes`
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.035); }
`;
const bar = keyframes`
  0%, 100% { transform: scaleY(.35); }
  50% { transform: scaleY(1); }
`;

// Over the app and its drawers, under modals and toasts.
const Layer = styled('div')({ position: 'fixed', inset: 0, zIndex: 1250, overflow: 'hidden' });

const Scrim = styled('div')({
  position: 'absolute',
  inset: 0,
  background: 'rgba(0, 0, 0, .5)',
  opacity: 0,
  transition: 'opacity .28s ease',
  '&[data-visible="true"]': { opacity: 1 },
});

const Sheet = styled('div')({
  // Joy colors icons from the theme unless told to follow the text.
  '--Icon-color': 'currentColor',
  '--sheet-bg': '#16181d',
  '--sheet-fg': '#fff',
  '--sheet-dim': 'rgba(255, 255, 255, .55)',
  '--sheet-chip': 'rgba(255, 255, 255, .1)',
  '--card-bg': 'rgba(255, 255, 255, .06)',
  '--card-edge': 'rgba(255, 255, 255, .09)',
  '&[data-mode="light"]': {
    '--sheet-bg': '#f8f7f4',
    '--sheet-fg': '#14161a',
    '--sheet-dim': 'rgba(20, 22, 26, .55)',
    '--sheet-chip': 'rgba(20, 22, 26, .07)',
    '--card-bg': '#fff',
    '--card-edge': 'rgba(20, 22, 26, .08)',
  },
  position: 'absolute',
  left: 8,
  right: 8,
  bottom: 'max(8px, env(safe-area-inset-bottom))',
  borderRadius: 38,
  background: 'var(--sheet-bg)',
  color: 'var(--sheet-fg)',
  boxShadow: '0 -10px 50px rgba(0, 0, 0, .45)',
  paddingBottom: 22,
  transform: 'translate3d(0, 108%, 0)',
  transition: `transform ${EXIT_MS}ms ${SPRING}`,
  willChange: 'transform',
  '&[data-visible="true"]': {
    transform: 'translate3d(0, var(--drag, 0px), 0)',
    transition: `transform 460ms ${SPRING}`,
  },
  '&[data-dragging="true"]': { transition: 'none' },
  '@media (prefers-reduced-motion: reduce)': {
    transform: 'none',
    opacity: 0,
    transition: 'opacity .2s ease',
    '&[data-visible="true"]': { transform: 'none', opacity: 1, transition: 'opacity .2s ease' },
  },
});

const Grip = styled('div')({ padding: '10px 14px 4px', cursor: 'grab', touchAction: 'none' });

const Handle = styled('div')({
  width: 38,
  height: 5,
  borderRadius: 3,
  margin: '0 auto 8px',
  background: 'var(--sheet-chip)',
});

const Header = styled('div')({
  position: 'relative',
  height: 44,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  fontSize: 17,
  fontWeight: 600,
  letterSpacing: '-0.01em',
});

const CloseButton = styled('button')({
  position: 'absolute',
  left: 0,
  top: 0,
  width: 44,
  height: 44,
  borderRadius: '50%',
  border: 0,
  padding: 0,
  display: 'grid',
  placeItems: 'center',
  background: 'var(--sheet-chip)',
  color: 'inherit',
  cursor: 'pointer',
  WebkitTapHighlightColor: 'transparent',
  transition: `transform .2s ${SPRING}`,
  '&:active': { transform: 'scale(.9)' },
});

const Track = styled('div')({
  display: 'flex',
  alignItems: 'center',
  gap: GAP,
  height: 212,
  padding: `0 calc(50% - ${CARD / 2}px)`,
  overflowX: 'auto',
  overflowY: 'hidden',
  scrollSnapType: 'x mandatory',
  overscrollBehaviorX: 'contain',
  touchAction: 'pan-x',
  scrollbarWidth: 'none',
  '&::-webkit-scrollbar': { display: 'none' },
});

const Card = styled('button')({
  position: 'relative',
  flex: `0 0 ${CARD}px`,
  height: 176,
  borderRadius: 44,
  border: '1px solid var(--card-edge)',
  padding: '0 14px 26px',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: 4,
  background: 'var(--card-bg)',
  color: 'inherit',
  font: 'inherit',
  cursor: 'pointer',
  scrollSnapAlign: 'center',
  WebkitTapHighlightColor: 'transparent',
  transform: 'scale(.82)',
  opacity: 0.6,
  transition: `transform .4s ${SPRING}, opacity .3s ease, box-shadow .4s ease`,
  '&[data-active="true"]': {
    transform: 'scale(1)',
    opacity: 1,
    boxShadow:
      'inset 0 -26px 36px -22px color-mix(in oklch, var(--vh) 85%, transparent), 0 18px 40px -20px color-mix(in oklch, var(--vh) 60%, transparent)',
  },
  '&[data-playing="true"]': { animation: `${pulse} 1.1s ease-in-out infinite` },
  '@media (prefers-reduced-motion: reduce)': { animation: 'none !important' },
});

const Meter = styled('div')({
  position: 'absolute',
  top: 38,
  left: 0,
  right: 0,
  height: 30,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 5,
  opacity: 0,
  transition: 'opacity .25s ease',
  '[data-active="true"] > &': { opacity: 0.35 },
  '[data-playing="true"] > &': { opacity: 1 },
  '& > i': {
    width: 5,
    height: '100%',
    borderRadius: 3,
    background: 'var(--vh)',
    transform: 'scaleY(.35)',
  },
  '[data-playing="true"] > & > i': { animation: `${bar} .7s ease-in-out infinite` },
  '& > i:nth-of-type(2)': { animationDelay: '-.45s' },
  '& > i:nth-of-type(3)': { animationDelay: '-.2s' },
  '& > i:nth-of-type(4)': { animationDelay: '-.6s' },
});

const Name = styled('span')({ fontSize: 20, fontWeight: 600, letterSpacing: '-0.01em', lineHeight: 1.2 });
const Description = styled('span')({ fontSize: 12.5, lineHeight: 1.3, color: 'var(--sheet-dim)' });

const Dots = styled('div')({
  display: 'flex',
  justifyContent: 'center',
  gap: 7,
  marginTop: 2,
  '& > i': {
    width: 6,
    height: 6,
    borderRadius: '50%',
    background: 'var(--sheet-fg)',
    opacity: 0.22,
    transition: `opacity .3s ease, transform .3s ${SPRING}`,
  },
  '& > i[data-on="true"]': { opacity: 0.9, transform: 'scale(1.25)' },
});

const Hint = styled('div')({
  marginTop: 14,
  minHeight: 36,
  padding: '0 24px',
  textAlign: 'center',
  fontSize: 13.5,
  lineHeight: 1.35,
  color: 'var(--sheet-dim)',
});

const optionKey = (id: string | null) => id ?? 'default';

/** Plays one voice's sample at a time; `playingKey` is the optionKey of the one playing. */
function useVoiceSample(onSamplePlaying?: (playing: boolean) => void) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingKey, setPlayingKey] = useState<string | null>(null);

  const stop = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audioRef.current = null;
    audio.pause();
    setPlayingKey(null);
    onSamplePlaying?.(false);
  }, [onSamplePlaying]);

  const play = (voice: RealtimeVoiceOption) => {
    stop();
    if (!voice.sampleUrl) return;
    const audio = new Audio(voice.sampleUrl);
    const finish = () => {
      if (audioRef.current === audio) stop();
    };
    audio.addEventListener('ended', finish);
    audio.addEventListener('error', finish);
    audioRef.current = audio;
    setPlayingKey(optionKey(voice.id));
    onSamplePlaying?.(true);
    void audio.play().catch(finish);
  };

  useEffect(
    () => () => {
      audioRef.current?.pause();
    },
    []
  );

  return { playingKey, play, stop };
}

/** Lets the sheet be dragged down by its grip, closing it past DISMISS_DRAG. */
function useDragToClose(sheetRef: React.RefObject<HTMLDivElement | null>, onClose: () => void) {
  const dragRef = useRef<{ startY: number; dy: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (event: React.PointerEvent) => {
    dragRef.current = { startY: event.clientY, dy: 0 };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dy = event.clientY - drag.startY;
    // Pulling up meets resistance; pulling down follows the finger.
    drag.dy = dy < 0 ? dy / 6 : dy;
    sheetRef.current?.style.setProperty('--drag', `${drag.dy}px`);
  };
  const onPointerUp = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragging(false);
    if (drag.dy > DISMISS_DRAG) onClose();
    else sheetRef.current?.style.removeProperty('--drag');
  };

  return { dragging, gripHandlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp } };
}

export interface RealtimeVoiceSheetProps {
  open: boolean;
  voices: readonly RealtimeVoiceOption[];
  selectedId: string | null;
  /** The voice the call in progress speaks with, or undefined when no call is. */
  callVoiceId?: string | null;
  /** Whether the call in progress can move to a voice without hanging up; otherwise the next call takes it. */
  switchesMidCall?: (id: string | null) => boolean;
  onSelect: (id: string | null) => void;
  onClose: () => void;
  onSamplePlaying?: (playing: boolean) => void;
}

/** The voice picker: a carousel where the centered card is the chosen voice and a tap on it plays a sample. */
export const RealtimeVoiceSheet: React.FC<RealtimeVoiceSheetProps> = ({
  open,
  voices,
  selectedId,
  callVoiceId,
  switchesMidCall,
  onSelect,
  onClose,
  onSamplePlaying,
}) => {
  const mode = useTheme().palette.mode;
  const { mounted, visible } = usePresence(open, EXIT_MS);
  const trackRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const settleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedIndex = Math.max(
    0,
    voices.findIndex(voice => voice.id === selectedId)
  );
  const selectedIndexRef = useRef(selectedIndex);
  const [active, setActive] = useState(selectedIndex);
  const { playingKey, play: playSample, stop: stopSample } = useVoiceSample(onSamplePlaying);
  const { dragging, gripHandlers } = useDragToClose(sheetRef, onClose);

  useLayoutEffect(() => {
    selectedIndexRef.current = selectedIndex;
  });

  useLayoutEffect(() => {
    if (!mounted || !open) return;
    // Only on opening: afterwards the carousel is the source of the selection.
    setActive(selectedIndexRef.current);
    if (trackRef.current) trackRef.current.scrollLeft = selectedIndexRef.current * STEP;
  }, [mounted, open]);

  useEffect(() => {
    if (open) return;
    stopSample();
  }, [open, stopSample]);

  useEffect(
    () => () => {
      if (settleRef.current) clearTimeout(settleRef.current);
    },
    []
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!mounted) return null;

  const choose = (index: number) => {
    if (index === active) return;
    setActive(index);
    stopSample();
    if (settleRef.current) clearTimeout(settleRef.current);
    // Settled, so a swipe across several cards saves only where it lands.
    settleRef.current = setTimeout(() => onSelect(voices[index].id), SETTLE_MS);
  };

  const handleScroll = () => {
    const track = trackRef.current;
    if (!track) return;
    choose(Math.min(voices.length - 1, Math.max(0, Math.round(track.scrollLeft / STEP))));
  };

  const handleCard = (index: number) => {
    if (index === active) {
      const voice = voices[index];
      if (playingKey === optionKey(voice.id)) stopSample();
      else playSample(voice);
      return;
    }
    const track = trackRef.current;
    // The scroll then moves the selection; without a scrollable track the tap sets it directly.
    if (track && track.scrollWidth > track.clientWidth) track.scrollTo({ left: index * STEP, behavior: 'smooth' });
    else choose(index);
  };

  const current = voices[active];
  const playing = playingKey !== null;
  const notYetSpeaking = callVoiceId !== undefined && current.id !== callVoiceId;
  const hint = playing
    ? 'Playing sample\u2026'
    : current.sampleUrl
      ? `Tap to hear ${current.name}`
      : 'Swipe to pick another voice';

  return (
    <Layer style={{ pointerEvents: visible ? 'auto' : 'none' }}>
      <Scrim data-testid="realtime-voice-sheet-scrim" data-visible={visible} onClick={onClose} />
      <Sheet
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label="Voice"
        data-testid="realtime-voice-sheet"
        data-visible={visible}
        data-mode={mode}
        data-dragging={dragging}
      >
        <Grip {...gripHandlers}>
          <Handle />
          <Header>
            <CloseButton
              type="button"
              aria-label="Close"
              data-testid="realtime-voice-sheet-close-btn"
              onPointerDown={event => event.stopPropagation()}
              onClick={onClose}
            >
              <Close sx={{ fontSize: 20 }} />
            </CloseButton>
            Voice
          </Header>
        </Grip>
        <Track ref={trackRef} data-testid="realtime-voice-sheet-track" onScroll={handleScroll}>
          {voices.map((voice, index) => {
            const key = optionKey(voice.id);
            return (
              <Card
                key={key}
                type="button"
                data-testid={`realtime-voice-option-${key}`}
                data-active={index === active}
                data-playing={playingKey === key}
                aria-pressed={index === active}
                style={{ '--vh': `oklch(0.74 0.12 ${voice.hue})` } as React.CSSProperties}
                onClick={() => handleCard(index)}
              >
                <Meter aria-hidden>
                  <i />
                  <i />
                  <i />
                  <i />
                </Meter>
                <Name>{voice.name}</Name>
                <Description>{voice.description}</Description>
              </Card>
            );
          })}
        </Track>
        <Dots aria-hidden>
          {voices.map((voice, index) => (
            <i key={optionKey(voice.id)} data-on={index === active} />
          ))}
        </Dots>
        <Hint data-testid="realtime-voice-sheet-hint">
          {hint}
          {notYetSpeaking && (
            <>
              <br />
              {switchesMidCall?.(current.id)
                ? `${current.name} speaks from the next reply`
                : `${current.name} speaks from your next call`}
            </>
          )}
        </Hint>
      </Sheet>
    </Layer>
  );
};
