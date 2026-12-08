import React from 'react';
import Typography from '@mui/joy/Typography';
import { keyframes } from '@mui/system';
import type { PromptMeta } from '@bike4mind/common';
import { VOICE_WORD_CLASS } from './rehypeVoiceWords';

const wordIn = keyframes`
  from { opacity: 0.16; }
  to { opacity: 1; }
`;
const shimmer = keyframes`
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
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
