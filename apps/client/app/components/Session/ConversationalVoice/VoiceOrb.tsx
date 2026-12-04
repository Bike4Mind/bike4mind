import React from 'react';
import { keyframes, styled } from '@mui/system';
import type { LiveState } from './callBarState';

export type OrbState = LiveState | 'connecting' | 'reconnecting' | 'dropped';

const spin = keyframes`
  to { transform: rotate(360deg); }
`;
const drift = keyframes`
  from { transform: translate(-14%, 10%); }
  to { transform: translate(12%, -12%); }
`;
const breathe = keyframes`
  0%, 100% { transform: scale(1); }
  30% { transform: scale(1.05); }
  55% { transform: scale(0.98); }
  80% { transform: scale(1.07); }
`;
const think = keyframes`
  0%, 100% { transform: scale(0.94); }
  50% { transform: scale(0.89); }
`;
const talk = keyframes`
  0%, 50%, 100% { transform: scale(1); }
  12% { transform: scale(1.08); }
  24% { transform: scale(0.97); }
  38% { transform: scale(1.12); }
  63% { transform: scale(1.1); }
  76% { transform: scale(0.98); }
  88% { transform: scale(1.06); }
`;

const COOL_FIELD = `conic-gradient(from 0deg, oklch(0.8 0.14 205 / 0) 0%, oklch(0.82 0.14 200 / .95) 16%, oklch(0.6 0.17 255 / 0) 34%, oklch(0.72 0.17 292 / .85) 52%, oklch(0.6 0.17 255 / 0) 70%, oklch(0.88 0.09 232 / .9) 86%, oklch(0.8 0.14 205 / 0) 100%)`;
const TEAL_FIELD = `conic-gradient(from 0deg, oklch(0.82 0.13 190 / 0) 0%, oklch(0.86 0.13 185 / .95) 16%, oklch(0.6 0.14 220 / 0) 34%, oklch(0.78 0.14 160 / .8) 52%, oklch(0.6 0.14 220 / 0) 70%, oklch(0.9 0.08 210 / .9) 86%, oklch(0.82 0.13 190 / 0) 100%)`;

const Root = styled('div')({ position: 'relative', flexShrink: 0 });

const Orb = styled('div', { shouldForwardProp: prop => prop !== 'orbState' })<{ orbState: OrbState }>(({
  orbState,
}) => {
  const connecting = orbState === 'connecting' || orbState === 'reconnecting';
  const still = orbState === 'muted' || orbState === 'dropped';
  const rootAnimation = still
    ? 'none'
    : connecting || orbState === 'thinking'
      ? `${think} 2.4s ease-in-out infinite`
      : orbState === 'speaking'
        ? `${talk} 1.8s ease-in-out infinite`
        : `${breathe} 1.4s ease-in-out infinite`;
  const filter =
    orbState === 'thinking'
      ? 'saturate(.45) brightness(.85)'
      : connecting
        ? 'grayscale(.7) brightness(.8)'
        : orbState === 'muted'
          ? 'grayscale(1) brightness(.75)'
          : orbState === 'dropped'
            ? 'grayscale(1) brightness(.6)'
            : 'none';
  const spinDuration = orbState === 'thinking' ? '1.5s' : '7s';

  return {
    width: '100%',
    height: '100%',
    borderRadius: '50%',
    overflow: 'hidden',
    position: 'relative',
    background:
      'radial-gradient(circle at 50% 58%, oklch(0.52 0.17 255) 0%, oklch(0.34 0.14 262) 62%, oklch(0.25 0.1 266) 100%)',
    boxShadow: 'inset 0 0 0 1px rgba(209,228,244,.07)',
    filter,
    animation: rootAnimation,
    '&::before': {
      content: '""',
      position: 'absolute',
      inset: '-30%',
      filter: 'blur(var(--blur))',
      background: orbState === 'speaking' ? TEAL_FIELD : COOL_FIELD,
      animation: still ? 'none' : `${spin} ${spinDuration} linear infinite`,
    },
    '&::after': {
      content: '""',
      position: 'absolute',
      inset: '20%',
      borderRadius: '50%',
      background: 'radial-gradient(circle, rgba(236,246,255,.8), rgba(236,246,255,0) 70%)',
      filter: 'blur(calc(var(--blur) * .8))',
      animation: still ? 'none' : `${drift} 4.2s ease-in-out infinite alternate`,
    },
    '@media (prefers-reduced-motion: reduce)': {
      animation: 'none',
      '&::before, &::after': { animation: 'none' },
    },
  };
});

const Ring = styled('div', { shouldForwardProp: prop => prop !== 'warn' })<{ warn: boolean }>(({ warn }) => ({
  position: 'absolute',
  inset: -5,
  borderRadius: '50%',
  border: '2px solid transparent',
  borderTopColor: warn ? 'oklch(0.8 0.14 75)' : 'rgba(209,228,244,.6)',
  animation: `${spin} .9s linear infinite`,
  pointerEvents: 'none',
  '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
}));

export const VoiceOrb: React.FC<{ state: OrbState; size?: number }> = ({ state, size = 24 }) => {
  const blur = Math.max(3, Math.round(size / 8));
  const style = { width: size, height: size, '--blur': `${blur}px` } as React.CSSProperties;
  return (
    <Root data-testid="voice-orb" data-state={state} style={style}>
      <Orb orbState={state} />
      {(state === 'connecting' || state === 'reconnecting') && <Ring aria-hidden warn={state === 'reconnecting'} />}
    </Root>
  );
};
