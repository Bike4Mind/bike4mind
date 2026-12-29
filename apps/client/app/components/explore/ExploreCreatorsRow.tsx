import React from 'react';
import { Box, Typography } from '@mui/joy';
import type { ExploreRail } from '@bike4mind/common';
import { ExplorePublisherAvatar } from './ExploreCard';
import { publisherName } from './exploreFormat';
import { ROW_QUERY } from './exploreLayout';

export const EXPLORE_CREATORS_SHOWN = 5;

/** The week's rising creators. A row that scrolls sideways on a phone. */
export function ExploreCreatorsRow({ creators }: { creators: ExploreRail['creators'] }) {
  return (
    <Box
      component="ul"
      // It scrolls on a phone, and nothing inside takes focus.
      tabIndex={0}
      aria-label="Rising creators"
      data-testid="explore-creators"
      sx={{
        listStyle: 'none',
        m: 0,
        p: 0,
        display: 'grid',
        gridAutoFlow: 'column',
        gridAutoColumns: '12.5rem',
        gap: 1.5,
        overflowX: 'auto',
        scrollbarWidth: 'none',
        [ROW_QUERY]: { gridAutoColumns: 'minmax(0, 1fr)', gap: 2 },
      }}
    >
      {creators.slice(0, EXPLORE_CREATORS_SHOWN).map((creator, index) => (
        <Box
          component="li"
          // The public list has no ids.
          key={`${creator.publisher.type}:${creator.publisher.id || index}`}
          data-testid="explore-creator"
          sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}
        >
          <ExplorePublisherAvatar publisher={creator.publisher} size="2.75rem" />
          <Box sx={{ minWidth: 0 }}>
            <Typography level="title-sm" noWrap>
              {publisherName(creator.publisher)}
            </Typography>
            <Typography level="body-xs" textColor="text.tertiary">
              {creator.pageCount === 1 ? '1 page' : `${creator.pageCount.toLocaleString()} pages`}
            </Typography>
          </Box>
        </Box>
      ))}
    </Box>
  );
}
