import React from 'react';
import { Box, Sheet, Skeleton, Typography } from '@mui/joy';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined';
import GroupIcon from '@mui/icons-material/Group';
import type { ArtifactListItem, ArtifactLiveState } from '@bike4mind/common';
import { RowMenu, RowQuickActions } from './ArtifactRowActions';
import { RowSourceLine, rowTitleLinkProps } from './ArtifactRowTitle';
import { ArtifactStatusBadge, PreviewBadge } from './ArtifactStatusBadge';
import { Sparkline } from './Sparkline';
import { RowPreview } from './artifactRowPreview';
import { useExploreEnabled } from '@client/app/hooks/useExploreEnabled';
import { formatRelativeDate, shortLiveUrl } from './artifactLibraryFormat';
import { displayTitle, type ArtifactActions } from './useArtifactActions';

const gridSx = {
  listStyle: 'none',
  m: 0,
  p: 0,
  display: 'grid',
  gap: 2,
  // min() keeps a single column inside a phone narrower than 280px.
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(280px, 100%), 1fr))',
} as const;

const aboveCardLink = { position: 'relative', zIndex: 1 } as const;

/** A reply's or file's kind, next to the Live badge. */
function PageKindBadge({ item }: { item: ArtifactListItem }) {
  if (item.rowKind !== 'page' || item.page.source.kind === 'bundle') return null;
  const isReply = item.page.source.kind === 'reply';
  const Icon = isReply ? ChatBubbleOutlineIcon : InsertDriveFileOutlinedIcon;
  return (
    <PreviewBadge live>
      <Icon sx={{ fontSize: 12 }} />
      {isReply ? 'Reply' : 'File'}
    </PreviewBadge>
  );
}

/** Access, views, the 7-day trend and the last view: the live card's footer. */
function LiveFooter({ live, updatedAt }: { live: ArtifactLiveState; updatedAt: string | Date }) {
  return (
    <>
      <ArtifactStatusBadge live={live} level="body-xs" />
      <Typography
        level="body-xs"
        textColor="text.secondary"
        startDecorator={<VisibilityOutlinedIcon sx={{ fontSize: 14 }} />}
        sx={{ flex: 'none' }}
      >
        {live.viewCount.toLocaleString()}
      </Typography>
      <Sparkline values={live.viewsLast7Days} width={40} height={16} />
      <Typography level="body-xs" textColor="text.tertiary" noWrap sx={{ ml: 'auto' }}>
        {/* Pages viewed before the daily counts existed have no last view yet. */}
        {live.lastViewedAt
          ? `Viewed ${formatRelativeDate(live.lastViewedAt)}`
          : `Updated ${formatRelativeDate(updatedAt)}`}
      </Typography>
    </>
  );
}

function ArtifactCard({ item, actions }: { item: ArtifactListItem; actions: ArtifactActions }) {
  const isPage = item.rowKind === 'page';
  const live = item.live;
  const { available: exploreAvailable } = useExploreEnabled();
  return (
    <Sheet
      component="li"
      variant="outlined"
      data-testid={isPage ? `artifact-library-row-page-${item.page.publicId}` : `artifact-library-row-${item.id}`}
      sx={{
        position: 'relative',
        borderRadius: 'lg',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        minWidth: 0,
        boxShadow: 'xs',
        transition: 'transform 150ms, box-shadow 150ms',
        '&:hover, &:focus-within': { transform: 'translateY(-2px)', boxShadow: 'md' },
        '@media (prefers-reduced-motion: reduce)': { '&:hover, &:focus-within': { transform: 'none' } },
        // Card actions show on hover or keyboard focus, and stay while their menu is open.
        '& .artifact-card-actions': { opacity: 0, transition: 'opacity 120ms' },
        '&:hover .artifact-card-actions, &:focus-within .artifact-card-actions, & .artifact-card-actions:has([aria-expanded="true"])':
          { opacity: 1 },
        '@media (hover: none)': { '& .artifact-card-actions': { opacity: 1 } },
      }}
    >
      <Box
        sx={{
          position: 'relative',
          aspectRatio: '16 / 10',
          width: '100%',
          overflow: 'hidden',
          borderBottom: '1px solid',
          borderColor: 'divider',
        }}
      >
        <RowPreview item={item} size="fill" />
        <Box
          sx={{
            position: 'absolute',
            top: 10,
            left: 10,
            maxWidth: 'calc(100% - 20px)',
            display: 'flex',
            flexWrap: 'wrap',
            gap: 0.75,
            zIndex: 1,
          }}
        >
          <PreviewBadge live={live !== null} data-testid={`artifact-library-badge-${item.id}`} />
          <PageKindBadge item={item} />
          {exploreAvailable && live?.listedInExplore && (
            <PreviewBadge live data-testid={`artifact-library-explore-chip-${item.id}`}>
              <ExploreOutlinedIcon sx={{ fontSize: 12 }} />
              In Explore
            </PreviewBadge>
          )}
          {exploreAvailable && live?.listedForTeam && (
            <PreviewBadge live data-testid={`artifact-library-explore-chip-${item.id}`}>
              <GroupIcon sx={{ fontSize: 12 }} />
              In team Explore
            </PreviewBadge>
          )}
        </Box>
        <Box
          className="artifact-card-actions"
          sx={{
            ...aboveCardLink,
            position: 'absolute',
            top: 8,
            right: 8,
            display: 'flex',
            gap: 0.25,
            p: 0.25,
            borderRadius: 'md',
            bgcolor: 'background.surface',
            boxShadow: 'sm',
          }}
        >
          <RowQuickActions item={item} actions={actions} />
          <RowMenu item={item} actions={actions} />
        </Box>
      </Box>
      <Box sx={{ px: 1.5, pt: 1.25, pb: 1.25, flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <Typography
          level="title-sm"
          {...rowTitleLinkProps(item)}
          data-testid="artifact-library-item-link"
          noWrap
          sx={{
            color: 'text.primary',
            textDecoration: 'none',
            '&::after': { content: '""', position: 'absolute', inset: 0 },
            '&:focus-visible': { outline: 'none' },
            '&:focus-visible::after': { outline: '2px solid', outlineColor: 'focusVisible', outlineOffset: '-2px' },
          }}
        >
          {displayTitle(item.title)}
        </Typography>
        <Typography
          level="body-xs"
          textColor="text.tertiary"
          noWrap
          sx={{ mt: 0.25, ...(live ? { fontFamily: 'code' } : {}) }}
          data-testid={`artifact-library-card-subtitle-${item.id}`}
        >
          {live ? (
            shortLiveUrl(live.url)
          ) : (
            <Box component="span" sx={aboveCardLink}>
              <RowSourceLine item={item} />
            </Box>
          )}
        </Typography>
        {/* Wraps rather than clipping the access word or the last view on a narrow card. */}
        <Box sx={{ mt: 1.25, display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, rowGap: 0.5 }}>
          {live ? (
            <LiveFooter live={live} updatedAt={item.updatedAt} />
          ) : (
            <Typography level="body-xs" textColor="text.tertiary" noWrap>
              Updated {formatRelativeDate(item.updatedAt)}
            </Typography>
          )}
        </Box>
      </Box>
    </Sheet>
  );
}

/** The gallery: a card per artifact or live page with a large preview, in the list's live-first order. */
export function ArtifactLibraryGrid({
  artifacts,
  actions,
}: {
  artifacts: ArtifactListItem[];
  actions: ArtifactActions;
}) {
  return (
    <Box component="ul" sx={gridSx} data-testid="artifact-library-grid">
      {artifacts.map(item => (
        <ArtifactCard key={`${item.rowKind}:${item.id}`} item={item} actions={actions} />
      ))}
    </Box>
  );
}

/** Six placeholder cards in the gallery's shape while the first page loads. */
export function ArtifactLibraryGridSkeleton() {
  return (
    <Box component="ul" sx={gridSx} data-testid="artifact-library-loading">
      {Array.from({ length: 6 }, (_, index) => (
        <Sheet key={index} component="li" variant="outlined" sx={{ borderRadius: 'lg', overflow: 'hidden' }}>
          <Skeleton variant="rectangular" sx={{ aspectRatio: '16 / 10', width: '100%', height: 'auto' }} />
          <Box sx={{ px: 1.5, py: 1.25 }}>
            <Skeleton variant="text" level="title-sm" width="70%" />
            <Skeleton variant="text" level="body-xs" width="55%" />
            <Skeleton variant="text" level="body-xs" width="85%" sx={{ mt: 1 }} />
          </Box>
        </Sheet>
      ))}
    </Box>
  );
}

export default ArtifactLibraryGrid;
