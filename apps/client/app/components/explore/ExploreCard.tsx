import React, { useState } from 'react';
import { Avatar, Box, Tooltip, Typography } from '@mui/joy';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import type { ExploreItem, ExplorePublisher } from '@bike4mind/common';
import { Sparkline } from '@client/app/components/artifacts/library/Sparkline';
import { formatCompactCount, initialsOf, publisherImageUrl, publisherName } from './exploreFormat';
import { ReactionPills } from './ReactionBar';
import type { TrackPageOpened } from './useExploreTracking';

/** Opening a listed page in full always leaves Explore in place. */
export const NEW_TAB_LINK = { target: '_blank', rel: 'noopener noreferrer' } as const;

/** Opens Quick look; given the element that asked, so focus can go back to it on close. */
export type OpenQuickLook = (opener: HTMLElement) => void;

/**
 * Click handler for a link to a page: a plain click (or Enter) opens Quick look, while Cmd/Ctrl/Shift-click
 * and middle-click (no `click` event at all) keep the link's own new-tab behavior.
 */
export function quickLookClick(onOpen: OpenQuickLook | undefined) {
  return (event: React.MouseEvent<HTMLElement>) => {
    if (!onOpen || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen(event.currentTarget);
  };
}

/** Reports a click that follows the link itself: any click Quick look did not take, or a middle click. */
export function pageOpenHandlers(onOpened: () => void) {
  return {
    onClick: (event: React.MouseEvent<HTMLElement>) => {
      // Alt-click downloads the link instead of opening it.
      if (!event.defaultPrevented && !event.altKey) onOpened();
    },
    onAuxClick: (event: React.MouseEvent<HTMLElement>) => {
      if (event.button === 1) onOpened();
    },
  };
}

/** A link that opens Quick look on a plain click and the page itself on any other. */
export function quickLookLinkHandlers(onOpen: OpenQuickLook | undefined, onOpened: () => void) {
  const openPage = pageOpenHandlers(onOpened);
  const openQuickLook = quickLookClick(onOpen);
  return {
    onClick: (event: React.MouseEvent<HTMLElement>) => {
      openQuickLook(event);
      openPage.onClick(event);
    },
    onAuxClick: openPage.onAuxClick,
  };
}

export function ExplorePublisherAvatar({ publisher, size }: { publisher: ExplorePublisher; size: string }) {
  const name = publisherName(publisher);
  return (
    <Avatar
      src={publisherImageUrl(publisher)}
      alt=""
      sx={{ width: size, height: size, fontSize: `calc(${size} * 0.42)`, flex: 'none' }}
    >
      {initialsOf(name)}
    </Avatar>
  );
}

/** `[background, circles]`. Fixed in both themes, each at 4.5:1 or better under white text. */
const COVER_COLORS: ReadonlyArray<readonly [string, string]> = [
  ['#0b3d6e', '#1f6fb8'],
  ['#5a1a46', '#a13a7e'],
  ['#0d4a40', '#1f8a76'],
  ['#4a2a0c', '#a05f1c'],
  ['#33246b', '#6b52c8'],
  ['#5c1f1f', '#b04a3c'],
];

/** From the id, not the position, so a page keeps its colours everywhere it appears. */
export function coverColors(publicId: string): readonly [string, string] {
  let hash = 0;
  for (const char of publicId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return COVER_COLORS[hash % COVER_COLORS.length];
}

/** The art for a page with no thumbnail. `showTitle` is off where the title already sits on or beside it. */
function ExploreCover({ item, showTitle }: { item: ExploreItem; showTitle: boolean }) {
  const [background, circles] = coverColors(item.publicId);
  return (
    <Box
      aria-hidden
      data-testid="explore-cover"
      sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'flex-end', p: 2 }}
      style={{ backgroundColor: background }}
    >
      <Box
        component="svg"
        viewBox="0 0 320 200"
        preserveAspectRatio="xMaxYMin slice"
        sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
      >
        <circle cx="270" cy="30" r="110" fill={circles} opacity="0.55" />
        <circle cx="270" cy="30" r="62" fill={circles} />
      </Box>
      {showTitle && (
        <Typography
          component="span"
          textColor="common.white"
          sx={{
            position: 'relative',
            fontSize: 'xl',
            fontWeight: 800,
            lineHeight: 1.2,
            display: '-webkit-box',
            WebkitLineClamp: 3,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            overflowWrap: 'anywhere',
          }}
        >
          {item.title}
        </Typography>
      )}
    </Box>
  );
}

export function ExploreThumbnail({ item, showTitle = false }: { item: ExploreItem; showTitle?: boolean }) {
  if (!item.thumbnailUrl) return <ExploreCover item={item} showTitle={showTitle} />;
  return (
    <Box
      component="img"
      src={item.thumbnailUrl}
      alt=""
      loading="lazy"
      sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
    />
  );
}

const badgeSx = {
  position: 'absolute',
  top: '0.625rem',
  left: '0.625rem',
  px: 1,
  py: 0.25,
  borderRadius: 'xl',
  fontSize: 'xs',
  fontWeight: 'xl',
  lineHeight: 1.4,
} as const;

function RankBadge({ rank }: { rank: number }) {
  return (
    <Box
      data-testid="explore-card-rank"
      sx={{ ...badgeSx, color: 'common.white', bgcolor: 'rgba(0 0 0 / 0.72)', fontVariantNumeric: 'tabular-nums' }}
    >
      #{rank}
    </Box>
  );
}

const NEW_FOR_MS = 24 * 60 * 60 * 1000;

/** Marks a teammate's page from the last day. */
function NewBadge() {
  return (
    <Box
      data-testid="explore-card-new"
      // On top of the page's own picture, so it stays white in both themes.
      sx={{ ...badgeSx, bgcolor: 'common.white', color: 'primary.700' }}
    >
      New
    </Box>
  );
}

/** Says what a click does. Shown with the lifted preview; the link's own name is the page's title. */
function QuickLookPill() {
  return (
    <Box
      aria-hidden
      className="explore-card-pill"
      sx={{
        position: 'absolute',
        right: '0.625rem',
        bottom: '0.625rem',
        px: 1.25,
        py: 0.5,
        borderRadius: 'xl',
        bgcolor: 'common.white',
        color: 'common.black',
        fontSize: 'xs',
        fontWeight: 'lg',
        opacity: 0,
        transition: 'opacity 150ms ease-out',
      }}
    >
      Quick look
    </Box>
  );
}

export type ExploreCardProps = {
  item: ExploreItem;
  /** Shown as a `#n` badge; null where the list is not a ranking. */
  rank?: number | null;
  /** A page from the viewer's team: marked New for its first day. */
  fromTeam?: boolean;
  /** Draws the last 7 days of views. */
  showTrend?: boolean;
  onOpen?: OpenQuickLook;
  onPageOpened?: TrackPageOpened;
};

/** One listed page. The whole card is a single link: Quick look on click, the live page in a new tab otherwise. */
export function ExploreCard({
  item,
  rank = null,
  fromTeam = false,
  showTrend = false,
  onOpen,
  onPageOpened,
}: ExploreCardProps) {
  const [now] = useState(() => Date.now());
  const isNew = fromTeam && now - new Date(item.publishedAt).getTime() < NEW_FOR_MS;
  return (
    <Box
      component="a"
      href={item.url}
      {...NEW_TAB_LINK}
      {...quickLookLinkHandlers(onOpen, () => onPageOpened?.(item, 'card'))}
      data-explore-id={item.publicId}
      aria-label={item.title}
      data-testid="explore-card"
      sx={{
        display: 'block',
        minWidth: 0,
        borderRadius: '1rem',
        color: 'inherit',
        textDecoration: 'none',
        '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.500', outlineOffset: '2px' },
        '&:hover .explore-card-pill, &:focus-visible .explore-card-pill': { opacity: 1 },
        '&:hover .explore-card-preview, &:focus-visible .explore-card-preview': {
          transform: 'translateY(-0.25rem)',
          boxShadow: 'lg',
        },
        '@media (prefers-reduced-motion: reduce)': {
          '& .explore-card-preview, & .explore-card-pill': { transition: 'none' },
          '&:hover .explore-card-preview, &:focus-visible .explore-card-preview': { transform: 'none' },
        },
      }}
    >
      <Box
        className="explore-card-preview"
        sx={{
          position: 'relative',
          aspectRatio: '16 / 10',
          mb: 1.5,
          borderRadius: '1rem',
          overflow: 'hidden',
          bgcolor: 'background.level1',
          transition: 'transform 150ms ease-out, box-shadow 150ms ease-out',
        }}
      >
        <ExploreThumbnail item={item} showTitle />
        {rank !== null && <RankBadge rank={rank} />}
        {isNew && <NewBadge />}
        <QuickLookPill />
      </Box>
      <Typography
        component="span"
        noWrap
        textColor="text.primary"
        sx={{ display: 'block', fontSize: '0.9375rem', fontWeight: 'xl' }}
      >
        {item.title}
      </Typography>
      <Box
        data-testid="explore-card-stats"
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          mt: 0.75,
          minWidth: 0,
          whiteSpace: 'nowrap',
          fontSize: 'xs',
          color: 'text.secondary',
        }}
      >
        <ExplorePublisherAvatar publisher={item.publisher} size="1.375rem" />
        <Typography level="body-xs" textColor="text.secondary" noWrap sx={{ flex: '1 1 auto', minWidth: 0 }}>
          {publisherName(item.publisher)}
        </Typography>
        {showTrend && (
          <Box sx={{ flex: 'none', width: '2.75rem', height: '1rem', '& svg': { width: '100%', height: '100%' } }}>
            <Sparkline values={item.dailyViews} width={44} height={16} />
          </Box>
        )}
        <Tooltip title={`${item.viewCount.toLocaleString()} views`} size="sm">
          <Typography
            level="body-xs"
            textColor="text.secondary"
            startDecorator={<VisibilityOutlinedIcon sx={{ fontSize: '0.875rem' }} />}
            sx={{ flex: 'none' }}
          >
            {formatCompactCount(item.viewCount)}
          </Typography>
        </Tooltip>
        <ReactionPills item={item} limit={1} />
      </Box>
    </Box>
  );
}

export default ExploreCard;
