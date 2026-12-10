import React, { useEffect, useRef } from 'react';
import { keyframes, styled } from '@mui/system';
import { smoothLevel } from './RealtimeVoiceHorizon';
import { getRealtimeCallVolume } from './useRealtimeVoice';

export type GlowState = 'connecting' | 'listening' | 'speaking' | 'muted' | 'dropped';

const TINTS = {
  caller: 'oklch(0.66 0.15 252)',
  agent: 'oklch(0.72 0.12 192)',
  idle: 'oklch(0.64 0.01 260)',
  alert: 'oklch(0.63 0.2 25)',
} as const;
type Tint = keyof typeof TINTS;

const TINT_OF: Record<GlowState, Tint> = {
  connecting: 'idle',
  listening: 'caller',
  speaking: 'agent',
  muted: 'idle',
  dropped: 'alert',
};

const CONNECTING_LEVEL = 0.35;
const SILENCED_AGENT_LEVEL = 0.25;

const breathe = keyframes`
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.05, 1.08); }
`;

// --k is the voice level and --p whether anyone holds the floor; both are eased in script, so a
// change of state glides instead of jumping. The tints are stacked and cross-faded, which keeps
// every frame on the compositor: nothing blurred is ever repainted.
const Root = styled('div')({
  '--k': 0,
  '--p': 0,
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: 0,
  height: 340,
  pointerEvents: 'none',
  transformOrigin: '50% 100%',
  animation: `${breathe} 5.5s ease-in-out infinite`,
  '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
});

const Haze = styled('div')({
  position: 'absolute',
  left: '-30%',
  right: '-30%',
  bottom: -18,
  height: 300,
  transformOrigin: '50% 100%',
  transform: 'scaleY(calc(.5 + var(--p) * .12 + var(--k) * .38))',
  opacity: 'calc(.25 + var(--p) * .2 + var(--k) * .35)',
  willChange: 'transform, opacity',
});

const Core = styled('div')({
  position: 'absolute',
  left: '18%',
  right: '18%',
  bottom: -30,
  height: 140,
  transformOrigin: '50% 100%',
  transform: 'scale(calc(.7 + var(--p) * .1 + var(--k) * .3), calc(.4 + var(--p) * .2 + var(--k) * .6))',
  opacity: 'calc(.15 + var(--p) * .25 + var(--k) * .35)',
  willChange: 'transform, opacity',
});

const Layer = styled('div')({
  position: 'absolute',
  inset: 0,
  opacity: 0,
  transition: 'opacity .6s ease',
  '&[data-on="true"]': { opacity: 1 },
});

const hazeFill = (color: string) =>
  `radial-gradient(ellipse 50% 60% at 50% 100%, color-mix(in oklch, ${color} 80%, transparent) 0%, color-mix(in oklch, ${color} 35%, transparent) 40%, transparent 78%)`;
const coreFill = (color: string) =>
  `radial-gradient(ellipse 50% 50% at 50% 100%, color-mix(in oklch, ${color} 45%, #fff) 0%, ${color} 40%, transparent 75%)`;

const ease = (prev: number, target: number) => prev + (target - prev) * (target > prev ? 0.25 : 0.08);

export interface RealtimeVoiceGlowProps {
  state: GlowState;
  /** The agent talks but its sound is off, so there is no level to follow. */
  agentMuted: boolean;
}

/** The light behind the call dock: it rises with whoever is talking and takes their color. */
export const RealtimeVoiceGlow: React.FC<RealtimeVoiceGlowProps> = ({ state, agentMuted }) => {
  const ref = useRef<HTMLDivElement>(null);
  const tint = TINT_OF[state];

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const held = state === 'connecting' || state === 'listening' || state === 'speaking';
    const fixed =
      state === 'connecting' ? CONNECTING_LEVEL : state === 'speaking' && agentMuted ? SILENCED_AGENT_LEVEL : null;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      node.style.setProperty('--p', held ? '1' : '0');
      node.style.setProperty('--k', String(fixed ?? (held ? CONNECTING_LEVEL : 0)));
      return;
    }
    let level = Number(node.style.getPropertyValue('--k')) || 0;
    let presence = Number(node.style.getPropertyValue('--p')) || 0;
    let frame = 0;
    const step = () => {
      frame = requestAnimationFrame(step);
      if (fixed !== null) level = ease(level, fixed);
      else if (held) level = smoothLevel(level, getRealtimeCallVolume(state === 'speaking' ? 'output' : 'input'));
      else level = ease(level, 0);
      presence = ease(presence, held ? 1 : 0);
      node.style.setProperty('--k', level.toFixed(3));
      node.style.setProperty('--p', presence.toFixed(3));
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [state, agentMuted]);

  return (
    <Root ref={ref} data-testid="realtime-voice-glow" data-tint={tint} aria-hidden>
      <Haze>
        {(Object.keys(TINTS) as Tint[]).map(name => (
          <Layer
            key={name}
            data-on={name === tint}
            style={{ background: hazeFill(TINTS[name]), filter: 'blur(22px)' }}
          />
        ))}
      </Haze>
      <Core>
        {(Object.keys(TINTS) as Tint[]).map(name => (
          <Layer
            key={name}
            data-on={name === tint}
            style={{ background: coreFill(TINTS[name]), filter: 'blur(14px)' }}
          />
        ))}
      </Core>
    </Root>
  );
};
