import React, { useState } from 'react';
import { Box, Button, Typography } from '@mui/joy';
import type { Theme } from '@mui/joy/styles';
import { keyframes } from '@mui/system';
import type { ExploreItem } from '@bike4mind/common';
import {
  ExplorePublisherAvatar,
  ExploreThumbnail,
  NEW_TAB_LINK,
  quickLookLinkHandlers,
  type OpenQuickLook,
} from './ExploreCard';
import { ReactionPills } from './ReactionBar';
import { formatCompactCount, publisherName } from './exploreFormat';
import { FOUR_COLUMN_QUERY, ROW_QUERY, visuallyHiddenSx } from './exploreLayout';
import type { TrackPageOpened } from './useExploreTracking';

const fadeIn = keyframes`from { opacity: 0; } to { opacity: 1; }`;

/** The stage's frame, shared with its skeleton. `alone`: one page, so no list beside it. */
export const stageSx = (alone: boolean) =>
  ({
    display: 'grid',
    flexShrink: 0,
    gap: { xs: 1.5, sm: 2 },
    gridTemplateColumns: 'minmax(0, 1fr)',
    gridTemplateRows: '23rem',
    ...(!alone && {
      gridTemplateRows: '23rem auto',
      [ROW_QUERY]: { gridTemplateColumns: 'minmax(0, 1fr) 17rem', gridTemplateRows: '25rem' },
      [FOUR_COLUMN_QUERY]: { gridTemplateColumns: 'minmax(0, 1fr) 20rem' },
    }),
  }) as const;

const clamp = (lines: number) =>
  ({
    display: '-webkit-box',
    WebkitLineClamp: lines,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    overflowWrap: 'anywhere',
  }) as const;

type StagePreviewProps = { item: ExploreItem; onOpen: OpenQuickLook; onPageOpened: TrackPageOpened };

function StagePreview({ item, onOpen, onPageOpened }: StagePreviewProps) {
  return (
    <Box
      sx={(theme: Theme) => ({
        position: 'relative',
        minWidth: 0,
        overflow: 'hidden',
        borderRadius: '1.25rem',
        // Text sits on the page's own picture, darkened, so its colours are the same in both themes.
        color: theme.vars.palette.common.white,
        bgcolor: theme.vars.palette.common.black,
      })}
    >
      <Box
        key={item.publicId}
        sx={{
          position: 'absolute',
          inset: 0,
          animation: `${fadeIn} 180ms ease-out`,
          '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
        }}
      >
        <ExploreThumbnail item={item} />
      </Box>
      <Box
        aria-hidden
        sx={{
          position: 'absolute',
          inset: 0,
          background: 'linear-gradient(to top, rgba(0 0 0 / 0.88) 0%, rgba(0 0 0 / 0.66) 45%, rgba(0 0 0 / 0.1) 100%)',
        }}
      />
      <Box
        sx={{
          position: 'absolute',
          insetInline: '1.125rem',
          bottom: '1.125rem',
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          [ROW_QUERY]: {
            insetInline: '1.75rem',
            bottom: '1.75rem',
            flexDirection: 'row',
            alignItems: 'flex-end',
            justifyContent: 'space-between',
          },
        }}
      >
        <Box sx={{ minWidth: 0, maxWidth: '34rem' }}>
          <Typography
            component="h2"
            textColor="inherit"
            sx={{
              ...clamp(2),
              fontSize: '1.625rem',
              fontWeight: 800,
              lineHeight: 1.15,
              letterSpacing: '-0.02em',
              [ROW_QUERY]: { fontSize: '2.125rem' },
            }}
          >
            {item.title}
          </Typography>
          {item.description && (
            <Typography level="body-md" textColor="inherit" sx={{ ...clamp(2), mt: 1 }}>
              {item.description}
            </Typography>
          )}
          <Box
            data-testid="explore-stage-stats"
            sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1.5, mt: 1.5, fontSize: 'sm' }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
              <ExplorePublisherAvatar publisher={item.publisher} size="1.75rem" />
              <Typography level="title-sm" textColor="inherit" noWrap>
                {publisherName(item.publisher)}
              </Typography>
            </Box>
            <span>{`+${formatCompactCount(item.periodViews)} today`}</span>
            <ReactionPills item={item} limit={1} />
          </Box>
        </Box>
        <Button
          component="a"
          href={item.url}
          {...NEW_TAB_LINK}
          {...quickLookLinkHandlers(onOpen, () => onPageOpened(item, 'stage'))}
          data-explore-id={item.publicId}
          aria-label={`Quick look at ${item.title}`}
          data-testid="explore-stage-open-btn"
          sx={(theme: Theme) => ({
            flex: 'none',
            borderRadius: 'xl',
            px: 2.5,
            bgcolor: theme.vars.palette.common.white,
            color: theme.vars.palette.common.black,
            '&:hover, &:active': { bgcolor: theme.vars.palette.neutral[200] },
          })}
        >
          Quick look
        </Button>
      </Box>
    </Box>
  );
}

type StageRowProps = { item: ExploreItem; rank: number; selected: boolean; onSelect: () => void };

function StageRow({ item, rank, selected, onSelect }: StageRowProps) {
  return (
    <Box
      component="button"
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      data-testid="explore-stage-item"
      sx={{
        position: 'relative',
        display: 'block',
        minWidth: 0,
        p: 0.75,
        textAlign: 'left',
        font: 'inherit',
        color: 'text.primary',
        cursor: 'pointer',
        borderRadius: '0.75rem',
        border: '1px solid',
        borderColor: selected ? 'divider' : 'transparent',
        bgcolor: selected ? 'background.surface' : 'transparent',
        '&:hover': { bgcolor: selected ? 'background.surface' : 'background.level1' },
        '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.500', outlineOffset: '2px' },
        [ROW_QUERY]: {
          display: 'grid',
          gridTemplateColumns: '1.5rem minmax(0, 1fr)',
          alignItems: 'center',
          gap: 1.5,
          px: 1.5,
          py: 1,
          borderRadius: '1rem',
        },
        [FOUR_COLUMN_QUERY]: { gridTemplateColumns: '1.5rem 6.25rem minmax(0, 1fr)' },
      }}
    >
      <Box
        component="span"
        sx={{
          display: 'block',
          textAlign: 'center',
          fontSize: '0.8125rem',
          fontWeight: 800,
          fontVariantNumeric: 'tabular-nums',
          color: selected ? 'primary.plainColor' : 'text.tertiary',
          [ROW_QUERY]: { fontSize: '1.375rem' },
        }}
      >
        {rank}
      </Box>
      <Box
        component="span"
        sx={{
          position: 'relative',
          display: 'block',
          aspectRatio: '16 / 10',
          mt: 0.5,
          borderRadius: '0.5rem',
          overflow: 'hidden',
          [ROW_QUERY]: { display: 'none', mt: 0 },
          [FOUR_COLUMN_QUERY]: { display: 'block' },
        }}
      >
        <ExploreThumbnail item={item} />
      </Box>
      <Box
        component="span"
        sx={{
          ...visuallyHiddenSx,
          [ROW_QUERY]: { position: 'static', width: 'auto', height: 'auto', clipPath: 'none', whiteSpace: 'normal' },
        }}
      >
        <Typography component="span" level="title-sm" fontWeight="xl" sx={{ ...clamp(2), lineHeight: 1.3 }}>
          {item.title}
        </Typography>
        <Typography
          component="span"
          level="body-xs"
          textColor="success.plainColor"
          fontWeight="lg"
          sx={{ display: 'block', mt: 0.5 }}
        >
          {`+${formatCompactCount(item.periodViews)} today`}
        </Typography>
      </Box>
    </Box>
  );
}

export type ExploreStageProps = {
  /** Today's top pages, best first. At least one. */
  items: ExploreItem[];
  onOpen: OpenQuickLook;
  onPageOpened: TrackPageOpened;
};

/** Today's top pages: one large, the rest in a ranked list that swaps it. */
export function ExploreStage({ items, onOpen, onPageOpened }: ExploreStageProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // A refetch can drop the selected page; the top one takes its place.
  const selected = items.find(item => item.publicId === selectedId) ?? items[0];
  const alone = items.length === 1;
  return (
    <Box component="section" aria-label="Today's top pages" data-testid="explore-stage" sx={stageSx(alone)}>
      <StagePreview item={selected} onOpen={onOpen} onPageOpened={onPageOpened} />
      {!alone && (
        <Box
          role="group"
          aria-label="Choose a page to preview"
          sx={{
            display: 'grid',
            gap: 1,
            minWidth: 0,
            gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
            [ROW_QUERY]: { gridTemplateColumns: 'minmax(0, 1fr)', gridTemplateRows: 'repeat(4, minmax(0, 1fr))' },
          }}
        >
          {items.map((item, index) => (
            <StageRow
              key={item.publicId}
              item={item}
              rank={index + 1}
              selected={item === selected}
              onSelect={() => setSelectedId(item.publicId)}
            />
          ))}
        </Box>
      )}
    </Box>
  );
}
