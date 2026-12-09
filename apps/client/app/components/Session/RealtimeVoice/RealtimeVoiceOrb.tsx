import { Box } from '@mui/joy';
import { keyframes } from '@mui/system';
import React, { useEffect, useRef } from 'react';

const drift = keyframes`
  from { transform: rotate(0deg) scale(1.05); }
  to { transform: rotate(360deg) scale(1.05); }
`;

// Film grain over the gradient, as an inline SVG so the orb needs no image asset.
const GRAIN =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='160' height='160' filter='url(%23n)' opacity='0.55'/%3E%3C/svg%3E\")";

const COLORS = [
  'radial-gradient(circle at 40% 64%, #0c5540 0%, transparent 38%)',
  'radial-gradient(circle at 44% 22%, #2f9c74 0%, transparent 40%)',
  'radial-gradient(circle at 74% 34%, #1f8f96 0%, transparent 44%)',
  'radial-gradient(circle at 4% 56%, #ded2ec 0%, transparent 30%)',
  'radial-gradient(circle at 98% 50%, #aebff5 0%, transparent 24%)',
  'radial-gradient(circle at 60% 100%, #74cfe2 0%, transparent 34%)',
  'radial-gradient(circle at 22% 12%, #7fc7b4 0%, transparent 30%)',
  'linear-gradient(160deg, #2a9a7a, #1c8790)',
].join(', ');

export interface RealtimeVoiceOrbProps {
  /** 0..1 loudness to swell with, read every frame while `live`. */
  getLevel: () => number;
  /** Whether a call is connected; a still orb otherwise. */
  live: boolean;
  children?: React.ReactNode;
}

/** The call screen's centerpiece: a grainy gradient sphere that swells with whoever is talking. */
export const RealtimeVoiceOrb: React.FC<RealtimeVoiceOrbProps> = ({ getLevel, live, children }) => {
  const sphereRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sphere = sphereRef.current;
    if (!sphere) return;
    if (!live) {
      sphere.style.setProperty('--orb-scale', '1');
      return;
    }
    let frame = 0;
    let level = 0;
    const tick = () => {
      // Eased toward the live level, so speech pulses rather than flickers.
      level += (Math.min(1, Math.max(0, getLevel())) - level) * 0.25;
      sphere.style.setProperty('--orb-scale', (1 + level * 0.14).toFixed(3));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [live, getLevel]);

  return (
    <Box
      sx={{
        position: 'relative',
        width: 'min(62vmin, 440px)',
        aspectRatio: '1',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Box
        ref={sphereRef}
        aria-hidden
        data-testid="realtime-voice-orb"
        sx={{
          position: 'absolute',
          inset: 0,
          borderRadius: '50%',
          overflow: 'hidden',
          transform: 'scale(var(--orb-scale, 1))',
          transition: 'transform 90ms linear',
          boxShadow: 'inset -18px -24px 60px rgba(8, 60, 52, 0.35), inset 14px 18px 48px rgba(255, 255, 255, 0.28)',
        }}
      >
        <Box
          sx={{
            position: 'absolute',
            inset: '-12%',
            backgroundImage: COLORS,
            filter: 'blur(10px)',
            animation: `${drift} ${live ? 14 : 36}s linear infinite`,
            '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
          }}
        />
        <Box sx={{ position: 'absolute', inset: 0, backgroundImage: GRAIN, mixBlendMode: 'overlay', opacity: 0.9 }} />
      </Box>
      <Box sx={{ position: 'relative' }}>{children}</Box>
    </Box>
  );
};
