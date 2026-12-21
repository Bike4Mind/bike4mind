import React from 'react';
import { Box, Button } from '@mui/joy';
import type { ExploreReactionType } from '@bike4mind/common';
import { REACTION_ORDER, REACTIONS } from './reactions';

type Lens = ExploreReactionType | undefined;

const LENSES: ReadonlyArray<{ value: Lens; label: string; testId: string }> = [
  { value: undefined, label: 'All', testId: 'explore-lens-all-btn' },
  ...REACTION_ORDER.map(type => ({
    value: type,
    label: `${REACTIONS[type].emoji} ${REACTIONS[type].lensLabel}`,
    testId: `explore-lens-${type}-btn`,
  })),
];

/** Re-ranks the current tab by one reaction. One scrolling row when the page is narrow. */
export function ExploreLensChips({ lens, onLensChange }: { lens: Lens; onLensChange: (lens: Lens) => void }) {
  return (
    <Box
      role="group"
      aria-label="Lens"
      data-testid="explore-lens-chips"
      sx={{ display: 'flex', flexShrink: 0, gap: 0.75, overflowX: 'auto', scrollbarWidth: 'none', flexWrap: 'nowrap' }}
    >
      {LENSES.map(({ value, label, testId }) => {
        const selected = lens === value;
        return (
          <Button
            key={testId}
            size="sm"
            variant="outlined"
            color={selected ? 'primary' : 'neutral'}
            aria-pressed={selected}
            onClick={() => !selected && onLensChange(value)}
            data-testid={testId}
            sx={{
              flex: 'none',
              minHeight: '2rem',
              px: 1.5,
              borderRadius: '1rem',
              fontWeight: selected ? 'lg' : 'md',
              whiteSpace: 'nowrap',
              ...(selected && { bgcolor: 'primary.softBg' }),
            }}
          >
            {label}
          </Button>
        );
      })}
    </Box>
  );
}

export default ExploreLensChips;
