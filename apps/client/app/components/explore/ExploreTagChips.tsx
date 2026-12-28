import React from 'react';
import { Box, Chip, Typography } from '@mui/joy';
import type { ExploreRail } from '@bike4mind/common';
import { formatGrowth } from './exploreFormat';

type ExploreTagChipsProps = { tags: ExploreRail['tags']; onTagClick: (tag: string) => void };

/** The week's trending tags, above a ranked list. Nothing when there are none. */
export function ExploreTagChips({ tags, onTagClick }: ExploreTagChipsProps) {
  if (tags.length === 0) return null;
  return (
    <Box
      role="group"
      aria-label="Trending tags"
      data-testid="explore-tags"
      sx={{ display: 'flex', flexShrink: 0, gap: 0.75, overflowX: 'auto', scrollbarWidth: 'none' }}
    >
      {tags.map(({ tag, growthPercent }) => (
        <Chip
          key={tag}
          variant="soft"
          color="neutral"
          onClick={() => onTagClick(tag)}
          data-testid="explore-tag"
          sx={{ flex: 'none' }}
          slotProps={{ action: { 'data-testid': 'explore-tag-btn' } as Record<string, string> }}
          endDecorator={
            growthPercent === null ? undefined : (
              <Typography
                component="span"
                level="body-xs"
                fontWeight="lg"
                textColor={growthPercent > 0 ? 'success.plainColor' : 'text.tertiary'}
                data-testid="explore-tag-growth"
              >
                {formatGrowth(growthPercent)}
              </Typography>
            )
          }
        >
          #{tag}
        </Chip>
      ))}
    </Box>
  );
}
