import React from 'react';
import { Box } from '@mui/joy';
import type { ExploreReactionType } from '@bike4mind/common';
import { ROW_QUERY } from './exploreLayout';
import { REACTION_ORDER, REACTIONS } from './reactions';

/** Fixed in both themes, each at 4.5:1 or better under white text. */
const MOODS: Record<ExploreReactionType, { color: string; line: string }> = {
  useful: { color: '#0b6bcb', line: 'Tools and guides' },
  beautiful: { color: '#b42361', line: 'Made to look at' },
  mindblown: { color: '#5b3fc4', line: 'How did they do that?' },
  hot: { color: '#b8430b', line: 'Everyone is opening these' },
};

/** One tile per reaction; picking one ranks Trending by it. */
export function ExploreMoodTiles({ onPick }: { onPick: (lens: ExploreReactionType) => void }) {
  return (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
        gap: 1.5,
        [ROW_QUERY]: { gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 2 },
      }}
    >
      {REACTION_ORDER.map(type => (
        <Box
          key={type}
          component="button"
          type="button"
          onClick={() => onPick(type)}
          data-testid="explore-mood-tile"
          sx={{
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'flex-end',
            minHeight: '7.5rem',
            px: 2.25,
            py: 2,
            border: 0,
            borderRadius: '1.25rem',
            overflow: 'hidden',
            textAlign: 'left',
            font: 'inherit',
            color: 'common.white',
            bgcolor: MOODS[type].color,
            cursor: 'pointer',
            transition: 'transform 150ms ease-out',
            '&:hover': { transform: 'translateY(-0.1875rem)' },
            '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.500', outlineOffset: '2px' },
            '@media (prefers-reduced-motion: reduce)': { transition: 'none', '&:hover': { transform: 'none' } },
          }}
        >
          <Box
            component="span"
            aria-hidden
            sx={{
              position: 'absolute',
              top: '0.25rem',
              right: '0.75rem',
              fontSize: '3.5rem',
              lineHeight: 1.2,
              transform: 'rotate(8deg)',
            }}
          >
            {REACTIONS[type].emoji}
          </Box>
          <Box component="span" sx={{ position: 'relative', fontSize: '1.0625rem', fontWeight: 800 }}>
            {REACTIONS[type].label}
          </Box>
          <Box component="span" sx={{ position: 'relative', fontSize: '0.8125rem' }}>
            {MOODS[type].line}
          </Box>
        </Box>
      ))}
    </Box>
  );
}
