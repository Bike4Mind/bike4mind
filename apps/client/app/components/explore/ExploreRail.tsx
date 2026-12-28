import React from 'react';
import { Box, Chip, Sheet, Typography } from '@mui/joy';
import type { ExploreRail as ExploreRailData } from '@bike4mind/common';
import { ExplorePublisherAvatar } from './ExploreCard';
import { formatCompactCount, formatGrowth, publisherName } from './exploreFormat';

const panelSx = {
  borderRadius: '0.75rem',
  p: '1rem',
  bgcolor: 'background.surface',
  display: 'flex',
  flexDirection: 'column',
  gap: 1.25,
} as const;

function PanelHeading({ children }: { children: React.ReactNode }) {
  return (
    <Typography
      level="body-xs"
      component="h2"
      textColor="text.tertiary"
      sx={{ textTransform: 'uppercase', fontWeight: 'lg', letterSpacing: '0.08em' }}
    >
      {children}
    </Typography>
  );
}

function RisingCreators({ creators }: { creators: ExploreRailData['creators'] }) {
  return (
    <Sheet variant="outlined" sx={panelSx} data-testid="explore-rail-creators">
      <PanelHeading>Rising creators</PanelHeading>
      <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 1.25 }}>
        {creators.map((creator, index) => (
          <Box
            component="li"
            // The public list has no ids.
            key={`${creator.publisher.type}:${creator.publisher.id || index}`}
            data-testid="explore-rail-creator"
            sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}
          >
            <ExplorePublisherAvatar publisher={creator.publisher} size="1.875rem" />
            <Box sx={{ minWidth: 0, flex: 1 }}>
              <Typography level="body-sm" fontWeight="lg" noWrap>
                {publisherName(creator.publisher)}
              </Typography>
              <Typography level="body-xs" textColor="text.tertiary">
                {creator.pageCount === 1 ? '1 page' : `${creator.pageCount.toLocaleString()} pages`}
              </Typography>
            </Box>
            <Typography level="body-xs" textColor="success.plainColor" fontWeight="lg" sx={{ flex: 'none' }}>
              +{formatCompactCount(creator.periodViews)}
            </Typography>
          </Box>
        ))}
      </Box>
    </Sheet>
  );
}

function TrendingTags({ tags, onTagClick }: { tags: ExploreRailData['tags']; onTagClick: (tag: string) => void }) {
  return (
    <Sheet variant="outlined" sx={panelSx} data-testid="explore-rail-tags">
      <PanelHeading>Trending tags</PanelHeading>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
        {tags.map(({ tag, growthPercent }) => (
          <Chip
            key={tag}
            variant="soft"
            color="neutral"
            onClick={() => onTagClick(tag)}
            data-testid="explore-rail-tag"
            slotProps={{ action: { 'data-testid': 'explore-rail-tag-btn' } as Record<string, string> }}
            endDecorator={
              growthPercent === null ? undefined : (
                <Typography
                  component="span"
                  level="body-xs"
                  fontWeight="lg"
                  textColor={growthPercent > 0 ? 'success.plainColor' : 'text.tertiary'}
                  data-testid="explore-rail-tag-growth"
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
    </Sheet>
  );
}

export type ExploreRailProps = {
  rail: ExploreRailData | undefined;
  onTagClick: (tag: string) => void;
};

/** Rising creators and trending tags beside the grid. An empty panel, or an empty rail, is not drawn. */
export function ExploreRail({ rail, onTagClick }: ExploreRailProps) {
  const creators = rail?.creators ?? [];
  const tags = rail?.tags ?? [];
  if (creators.length === 0 && tags.length === 0) return null;
  return (
    <Box data-testid="explore-rail" sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      {creators.length > 0 && <RisingCreators creators={creators} />}
      {tags.length > 0 && <TrendingTags tags={tags} onTagClick={onTagClick} />}
    </Box>
  );
}

export default ExploreRail;
