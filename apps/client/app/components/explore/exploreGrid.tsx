import React from 'react';
import { Box } from '@mui/joy';
import { ExploreCardSkeleton } from './ExploreStates';

/** Up to four cards in a row. min() keeps one column on a phone narrower than the card's minimum. */
export const gridSx = {
  listStyle: 'none',
  m: 0,
  p: 0,
  display: 'grid',
  columnGap: '1.25rem',
  rowGap: '1.75rem',
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(max(13.5rem, calc((100% - 3.75rem) / 4)), 100%), 1fr))',
} as const;

export function SkeletonCards({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <li key={`skeleton-${index}`}>
          <ExploreCardSkeleton />
        </li>
      ))}
    </>
  );
}

const INITIAL_SKELETONS = 8;

/** The card grid before its first pages arrive. */
export function ExploreGridLoading() {
  return (
    <Box component="ul" sx={gridSx} data-testid="explore-loading">
      <SkeletonCards count={INITIAL_SKELETONS} />
    </Box>
  );
}
