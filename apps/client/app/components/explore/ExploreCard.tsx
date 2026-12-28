import React, { useState } from 'react';
import { Avatar, Box, Sheet, Tooltip, Typography } from '@mui/joy';
import type { Theme } from '@mui/joy/styles';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import type { ExploreItem, ExplorePeriod, ExplorePublisher, ExploreTab } from '@bike4mind/common';
import { Sparkline } from '@client/app/components/artifacts/library/Sparkline';
import { formatRelativeDate } from '@client/app/components/artifacts/library/artifactLibraryFormat';
import { formatCompactCount, initialsOf, periodLabel, publisherImageUrl, publisherName } from './exploreFormat';
import { ReactionPills } from './ReactionBar';
import { isRankedTab } from './exploreSearch';
import type { TrackPageOpened } from './useExploreTracking';

const KIND_LABELS: Record<ExploreItem['kind'], string> = { page: 'Page', reply: 'Reply', file: 'File' };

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

/** The art for a page with no thumbnail: the title set large on a tile with a soft primary glow. */
export function ExploreCover({ title, size = 'card' }: { title: string; size?: 'card' | 'spotlight' }) {
  return (
    <Box
      aria-hidden
      sx={(theme: Theme) => ({
        position: 'absolute',
        inset: 0,
        display: 'flex',
        alignItems: 'flex-end',
        p: size === 'spotlight' ? 3 : 2,
        bgcolor: 'background.level1',
        backgroundImage: `radial-gradient(circle at 80% 15%, rgba(${theme.vars.palette.primary.mainChannel} / 0.22), transparent 60%)`,
      })}
    >
      <Typography
        level={size === 'spotlight' ? 'h2' : 'h4'}
        component="span"
        sx={{
          fontWeight: 'xl',
          color: 'text.primary',
          display: '-webkit-box',
          WebkitLineClamp: 3,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
          wordBreak: 'break-word',
        }}
      >
        {title}
      </Typography>
    </Box>
  );
}

export function ExploreThumbnail({ item, size = 'card' }: { item: ExploreItem; size?: 'card' | 'spotlight' }) {
  if (!item.thumbnailUrl) return <ExploreCover title={item.title} size={size} />;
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
  px: 0.75,
  py: 0.25,
  borderRadius: 'xl',
  fontSize: 'xs',
  fontWeight: 'lg',
  lineHeight: 1.4,
} as const;

function RankBadge({ rank }: { rank: number }) {
  const podium = rank <= 3;
  return (
    <Box
      data-testid="explore-card-rank"
      sx={(theme: Theme) => ({
        ...badgeSx,
        left: '0.625rem',
        color: theme.vars.palette.common.white,
        background: podium
          ? `linear-gradient(135deg, ${theme.vars.palette.warning[400]}, ${theme.vars.palette.warning[600]})`
          : 'rgba(0 0 0 / 0.6)',
        boxShadow: podium ? 'sm' : undefined,
      })}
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
      sx={(theme: Theme) => ({
        ...badgeSx,
        left: '0.625rem',
        // On top of the page's own picture, so it stays white in both themes.
        bgcolor: theme.vars.palette.common.white,
        color: theme.vars.palette.primary[700],
      })}
    >
      New
    </Box>
  );
}

/** Period gains where the tab ranks by views, total views on New and Your team, then the 7-day trend. */
export function ExploreCardStats({ item, tab, period }: { item: ExploreItem; tab: ExploreTab; period: ExplorePeriod }) {
  return (
    <Tooltip title={`${item.viewCount.toLocaleString()} views`} size="sm">
      <Box
        data-testid="explore-card-stats"
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          whiteSpace: 'nowrap',
          mt: 'auto',
          pt: 1,
          borderTop: '1px solid',
          borderColor: 'divider',
        }}
      >
        {!isRankedTab(tab) ? (
          <Typography
            level="body-xs"
            textColor="text.secondary"
            startDecorator={<VisibilityOutlinedIcon sx={{ fontSize: '0.875rem' }} />}
          >
            {formatCompactCount(item.viewCount)}
          </Typography>
        ) : (
          <Typography level="body-xs" textColor="success.plainColor" fontWeight="lg">
            +{formatCompactCount(item.periodViews)} {periodLabel(period)}
          </Typography>
        )}
        <Box sx={{ ml: 'auto', width: '2.75rem', height: '1rem', '& svg': { width: '100%', height: '100%' } }}>
          <Sparkline values={item.dailyViews} width={44} height={16} />
        </Box>
        <ReactionPills item={item} limit={1} />
      </Box>
    </Tooltip>
  );
}

export type ExploreCardProps = {
  item: ExploreItem;
  /** Shown as a `#n` badge; null on New and Your team, which list newest first. */
  rank: number | null;
  tab: ExploreTab;
  period: ExplorePeriod;
  onOpen?: OpenQuickLook;
  onPageOpened?: TrackPageOpened;
};

/** One listed page. The whole card is a single link: Quick look on click, the live page in a new tab otherwise. */
export function ExploreCard({ item, rank, tab, period, onOpen, onPageOpened }: ExploreCardProps) {
  const [now] = useState(() => Date.now());
  const isNew = tab === 'team' && now - new Date(item.publishedAt).getTime() < NEW_FOR_MS;
  return (
    <Sheet
      component="a"
      href={item.url}
      {...NEW_TAB_LINK}
      {...quickLookLinkHandlers(onOpen, () => onPageOpened?.(item, 'card'))}
      data-explore-id={item.publicId}
      aria-label={item.title}
      variant="outlined"
      data-testid="explore-card"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minWidth: 0,
        overflow: 'hidden',
        borderRadius: '0.75rem',
        bgcolor: 'background.surface',
        color: 'inherit',
        textDecoration: 'none',
        transition: 'transform 150ms ease-out, box-shadow 150ms ease-out, border-color 150ms ease-out',
        '&:hover': { transform: 'translateY(-3px)', boxShadow: 'md', borderColor: 'primary.outlinedBorder' },
        '&:focus-visible': {
          outline: '2px solid',
          outlineColor: 'primary.500',
          outlineOffset: '2px',
          transform: 'none',
        },
        '@media (prefers-reduced-motion: reduce)': { transition: 'none', '&:hover': { transform: 'none' } },
      }}
    >
      <Box
        sx={{
          position: 'relative',
          aspectRatio: '16 / 10',
          overflow: 'hidden',
          borderBottom: '1px solid',
          borderColor: 'divider',
        }}
      >
        <ExploreThumbnail item={item} />
        {rank !== null && <RankBadge rank={rank} />}
        {isNew && <NewBadge />}
        <Box
          data-testid="explore-card-kind"
          sx={{
            ...badgeSx,
            right: '0.625rem',
            bgcolor: 'background.surface',
            color: 'text.secondary',
            boxShadow: 'xs',
          }}
        >
          {KIND_LABELS[item.kind]}
        </Box>
      </Box>
      <Box sx={{ p: 1.5, display: 'flex', flexDirection: 'column', gap: 0.75, flex: 1, minWidth: 0 }}>
        <Typography level="title-md" fontWeight="lg" noWrap>
          {item.title}
        </Typography>
        {item.description && (
          <Typography
            level="body-sm"
            textColor="text.secondary"
            sx={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
          >
            {item.description}
          </Typography>
        )}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
          <ExplorePublisherAvatar publisher={item.publisher} size="1.375rem" />
          <Typography level="body-xs" textColor="text.secondary" noWrap>
            {publisherName(item.publisher)}
            {' \u00b7 '}
            {formatRelativeDate(item.publishedAt)}
          </Typography>
        </Box>
        <ExploreCardStats item={item} tab={tab} period={period} />
      </Box>
    </Sheet>
  );
}

export default ExploreCard;
