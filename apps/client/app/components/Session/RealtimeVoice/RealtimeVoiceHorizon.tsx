import React, { useEffect, useRef } from 'react';
import Box from '@mui/joy/Box';
import { useTheme } from '@mui/joy/styles';
import { getRealtimeCallVolume, useRealtimeVoiceStore } from './useRealtimeVoice';

const CALLER = 'oklch(0.6 0.17 250)';
const AGENT = 'oklch(0.72 0.12 192)';
const REST_LEVEL = 0.4;

/** One animation frame of the glow's level: quick to rise, slow to fall. */
export function smoothLevel(prev: number, raw: number): number {
  // Speech sits around 0.05-0.3 on the SDK's scale; the square root spreads it over the glow's range.
  const target = Math.min(1, Math.sqrt(Math.max(0, raw)) * 1.4);
  return prev + (target - prev) * (target > prev ? 0.25 : 0.08);
}

/** A pool of light over the composer that rises and falls with whoever is talking: blue for the caller, teal for the agent. */
export const RealtimeVoiceHorizon: React.FC = () => {
  const theme = useTheme();
  // Muting silences only the caller; the agent's glow stays while it talks.
  const live = useRealtimeVoiceStore(s => s.phase === 'connected' && (!s.muted || s.mode === 'speaking'));
  const agent = useRealtimeVoiceStore(s => s.mode === 'speaking');
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!live) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      ref.current?.style.setProperty('--lv', String(REST_LEVEL));
      return;
    }
    let level = 0;
    let frame = 0;
    const step = () => {
      frame = requestAnimationFrame(step);
      const speaking = useRealtimeVoiceStore.getState().mode === 'speaking';
      level = smoothLevel(level, getRealtimeCallVolume(speaking ? 'output' : 'input'));
      ref.current?.style.setProperty('--lv', level.toFixed(3));
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [live]);

  if (!live) return null;
  const color = agent ? AGENT : CALLER;

  return (
    <Box
      ref={ref}
      data-testid="realtime-voice-horizon"
      aria-hidden
      sx={{
        '--lv': 0,
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        mixBlendMode: theme.palette.mode === 'dark' ? 'screen' : 'multiply',
      }}
    >
      <Box sx={{ position: 'absolute', left: 0, right: 0, bottom: '100%', height: 80, overflow: 'hidden' }}>
        <Box
          sx={{
            position: 'absolute',
            left: '32%',
            right: '32%',
            bottom: -35,
            height: 70,
            borderRadius: '50%',
            filter: 'blur(22px)',
            backgroundColor: `color-mix(in oklch, ${color} 35%, transparent)`,
            transformOrigin: '50% 100%',
            transform: 'scale(calc(.85 + var(--lv) * .25), calc(.4 + var(--lv) * .9))',
            opacity: 'calc(.25 + var(--lv) * .45)',
            transition: 'background-color .4s',
          }}
        />
      </Box>
    </Box>
  );
};
