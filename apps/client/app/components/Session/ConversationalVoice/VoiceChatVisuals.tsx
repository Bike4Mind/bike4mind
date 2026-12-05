import React from 'react';
import Box from '@mui/joy/Box';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import { keyframes } from '@mui/system';
import GraphicEq from '@mui/icons-material/GraphicEq';
import type { PromptMeta } from '@bike4mind/common';
import { VOICE_WORD_CLASS } from './rehypeVoiceWords';

const LISTENING = 'oklch(0.74 0.14 248)';

const wordIn = keyframes`
  from { opacity: 0.16; }
  to { opacity: 1; }
`;
const shimmer = keyframes`
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
`;
const eq = keyframes`
  from { transform: scaleY(0.14); }
  to { transform: scaleY(1); }
`;

export const isSpokenTurn = (promptMeta: Partial<PromptMeta> | undefined): boolean =>
  promptMeta?.session?.inputMode === 'voice';

/** Fades in the word spans rehypeVoiceWords adds to a streaming voice reply. */
export const voiceWordsSx = {
  [`& .${VOICE_WORD_CLASS}`]: {
    animation: `${wordIn} .38s ease-out both`,
    '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
  },
};

export const SpokenTag: React.FC = () => (
  <Box
    data-testid="voice-spoken-tag"
    sx={{ display: 'flex', alignItems: 'center', gap: '4px', mt: '4px', color: 'text.tertiary', fontSize: '11px' }}
  >
    <GraphicEq sx={{ fontSize: 14 }} />
    Spoken
  </Box>
);

/** What the agent is doing before its spoken reply starts, as a shimmering line. */
export const VoiceThinkingLine: React.FC<{ status: string }> = ({ status }) => (
  <Typography
    data-testid="voice-thinking-line"
    level="body-sm"
    sx={{
      color: 'transparent',
      backgroundImage:
        'linear-gradient(90deg, var(--joy-palette-text-tertiary) 0%, var(--joy-palette-text-primary) 45%, var(--joy-palette-text-tertiary) 90%)',
      backgroundSize: '220% 100%',
      backgroundClip: 'text',
      WebkitBackgroundClip: 'text',
      animation: `${shimmer} 1.6s linear infinite`,
      '@media (prefers-reduced-motion: reduce)': { animation: 'none', color: 'text.tertiary' },
    }}
  >
    {status}
  </Typography>
);

const EQ_BAR_DELAYS = [0, 0.18, 0.06, 0.24, 0.12];

/** Stands in for the caller's words while they talk; the transcript arrives once they stop. */
export const CallerSpeakingBubble: React.FC = () => {
  const theme = useTheme();
  return (
    <Box
      data-testid="voice-caller-speaking"
      role="status"
      aria-label="You are speaking"
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: '3px',
        height: 44,
        padding: '12px 16px',
        borderRadius: '8px',
        border: '1px dashed',
        borderColor: 'border.soft',
        backgroundColor: theme.palette.mode === 'dark' ? 'background.panel' : '#F4F7F9',
      }}
    >
      {EQ_BAR_DELAYS.map((delay, i) => (
        <Box
          key={i}
          sx={{
            width: 3,
            height: 16,
            borderRadius: 2,
            backgroundColor: LISTENING,
            transformOrigin: 'center',
            animation: `${eq} .5s ease-in-out ${delay}s infinite alternate`,
            '@media (prefers-reduced-motion: reduce)': { animation: 'none', transform: 'scaleY(.5)' },
          }}
        />
      ))}
    </Box>
  );
};
