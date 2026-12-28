import { memo, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import IconButton from '@mui/joy/IconButton';
import Skeleton from '@mui/joy/Skeleton';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { useNearViewport } from '../ArtifactThumbnail';
import { sourceLine } from '../artifactLibrary';
import { ExternalLinkIcon, EyeIcon, LinkIcon } from '../icons';
import { ArtifactCardMenu } from './ArtifactMenu';
import { ArtifactPreview, useCardPreview } from './ArtifactPreview';
import { AccessStatus, LiveBadge } from './artifactLive';
import { relativeAge, shortLiveUrl } from './artifactFormat';
import { menuHandlers, type ArtifactItemProps } from './artifactItem';
import { Sparkline } from './Sparkline';
import { toTarget } from './useArtifactActions';

export const GALLERY_COLUMNS = 'repeat(auto-fill, minmax(min(280px, 100%), 1fr))';

/** The card footer's age: when a live page was last viewed, else when the artifact last changed. */
export function cardFooterAge(
  summary: Pick<ArtifactItemProps['summary'], 'updatedAt' | 'live'>,
  now: Date = new Date()
): string {
  const viewed = summary.live?.lastViewedAt ? relativeAge(summary.live.lastViewedAt, now) : '';
  if (viewed) return `Viewed ${viewed}`;
  const updated = relativeAge(summary.updatedAt, now);
  return updated ? `Updated ${updated}` : '';
}

const quickButtonSx = {
  bgcolor: 'background.surface',
  boxShadow: 'sm',
  '&:hover': { bgcolor: 'background.level1' },
} as const;

/**
 * One artifact as a gallery card: a large rendered preview with a `Live` or `Not published` badge,
 * the title, the short live URL (or where it came from), and a footer with access, views, a 7-day
 * sparkline and the last view. Copy link, Open and the menu show on hover or focus only.
 * Memoized because a keystroke in the search re-renders the place.
 */
export const ArtifactGalleryCard = memo(function ArtifactGalleryCard({
  summary,
  body,
  selected,
  mode,
  actions,
  onSelect,
  onExpand,
  onOpenInChat,
  onPublish,
  onPageSettings,
  onShowInTown,
  onNear,
  scroller,
}: ArtifactItemProps) {
  const root = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const target = toTarget(summary);
  const live = target.live;
  const near = useNearViewport(root, scroller);

  const image = useCardPreview(summary, near, onNear);

  return (
    <Box
      // Shift+F10 and the context-menu key reach here as `contextmenu`, on the focused card.
      onContextMenu={event => {
        event.preventDefault();
        setMenuOpen(true);
      }}
      sx={{
        position: 'relative',
        minWidth: 0,
        display: 'flex',
        '&:hover .artifacts-place-card-quick, &:focus-within .artifacts-place-card-quick': { opacity: 1 },
        '&:hover .artifacts-place-card-more, &:focus-within .artifacts-place-card-more': { opacity: 1 },
      }}
    >
      <Box
        component="button"
        type="button"
        ref={root}
        onClick={() => onSelect(summary)}
        onDoubleClick={() => onExpand(summary)}
        aria-pressed={selected}
        data-testid="artifacts-place-card"
        data-artifact-id={summary.id}
        sx={theme => ({
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          p: 0,
          m: 0,
          textAlign: 'left',
          font: 'inherit',
          color: 'inherit',
          cursor: 'pointer',
          overflow: 'hidden',
          borderRadius: 'lg',
          border: '1px solid',
          borderColor: selected ? 'primary.outlinedBorder' : 'neutral.outlinedBorder',
          boxShadow: selected ? `0 0 0 1px ${theme.vars.palette.primary.outlinedBorder}` : 'xs',
          bgcolor: 'background.surface',
          transition: 'border-color 120ms, transform 150ms',
          '&:hover': { borderColor: selected ? 'primary.outlinedBorder' : 'neutral.outlinedHoverBorder' },
          [theme.focus.selector]: theme.focus.default,
        })}
      >
        <Box
          sx={{
            position: 'relative',
            width: '100%',
            aspectRatio: '16 / 10',
            overflow: 'hidden',
            bgcolor: 'background.level1',
            borderBottom: '1px solid',
            borderColor: 'divider',
          }}
          data-testid="artifacts-place-card-thumb"
        >
          <ArtifactPreview summary={summary} body={body} image={image} near={near} mode={mode} avatarSize={40} />
          <Box sx={{ position: 'absolute', top: 10, left: 10, zIndex: 1 }}>
            <LiveBadge live={live !== null} testId="artifacts-place-card-badge" />
          </Box>
        </Box>
        <Box sx={{ px: 1.5, pt: 1.25, pb: 1.25, minWidth: 0, width: '100%' }}>
          <Typography level="title-sm" noWrap title={summary.title} data-testid="artifacts-place-card-title">
            {summary.title}
          </Typography>
          <Typography
            level="body-xs"
            textColor="text.tertiary"
            noWrap
            title={live?.url}
            sx={{ mt: 0.25, ...(live ? { fontFamily: 'code' } : {}) }}
            data-testid={live ? 'artifacts-place-card-url' : 'artifacts-place-card-source'}
          >
            {live ? shortLiveUrl(live.url) : sourceLine(summary.source)}
          </Typography>
          <Stack direction="row" alignItems="center" spacing={1} sx={{ mt: 1, minWidth: 0 }}>
            <AccessStatus live={live} dense testId="artifacts-place-card-status" />
            {live && (
              <>
                <Stack
                  direction="row"
                  alignItems="center"
                  spacing={0.5}
                  sx={{ color: 'text.secondary' }}
                  data-testid="artifacts-place-card-views"
                >
                  <EyeIcon />
                  <Typography level="body-xs" textColor="text.secondary">
                    {live.viewCount.toLocaleString()}
                  </Typography>
                </Stack>
                <Box sx={{ flex: '1 1 0', minWidth: 12, maxWidth: 56 }}>
                  <Sparkline values={live.viewsLast7Days} fluid />
                </Box>
              </>
            )}
            <Typography
              level="body-xs"
              textColor="text.tertiary"
              noWrap
              sx={{ ml: 'auto !important', pl: 1, flexShrink: 0 }}
              data-testid="artifacts-place-card-age"
            >
              {cardFooterAge(summary)}
            </Typography>
          </Stack>
        </Box>
      </Box>
      <Stack direction="row" spacing={0.5} sx={{ position: 'absolute', top: 8, right: 8, zIndex: 2 }}>
        {live && (
          <Stack
            direction="row"
            spacing={0.5}
            className="artifacts-place-card-quick"
            sx={{ opacity: menuOpen ? 1 : 0, transition: 'opacity 120ms' }}
          >
            <Tooltip title="Copy link" size="sm">
              <IconButton
                size="sm"
                variant="soft"
                color="neutral"
                aria-label={`Copy live link for ${summary.title}`}
                onClick={() => actions.copyLiveLink(target)}
                data-testid="artifacts-place-card-copy-btn"
                sx={quickButtonSx}
              >
                <LinkIcon />
              </IconButton>
            </Tooltip>
            <Tooltip title="Open" size="sm">
              <IconButton
                size="sm"
                variant="soft"
                color="neutral"
                aria-label={`Open live page for ${summary.title}`}
                onClick={() => actions.openLivePage(target)}
                data-testid="artifacts-place-card-open-btn"
                sx={quickButtonSx}
              >
                <ExternalLinkIcon />
              </IconButton>
            </Tooltip>
          </Stack>
        )}
        <ArtifactCardMenu
          inline
          open={menuOpen}
          onOpenChange={setMenuOpen}
          title={summary.title}
          selected={false}
          live={live !== null}
          buttonSx={{ ...quickButtonSx, transition: 'opacity 120ms' }}
          handlers={menuHandlers(summary, target, {
            actions,
            onSelect,
            onOpenInChat,
            onPublish,
            onPageSettings,
            onShowInTown,
          })}
        />
      </Stack>
    </Box>
  );
});

/** A loading card the same size as a real one. */
export function GallerySkeletonCard() {
  return (
    <Box
      sx={{ borderRadius: 'lg', border: '1px solid', borderColor: 'divider', overflow: 'hidden' }}
      data-testid="artifacts-place-skeleton-card"
    >
      <Box sx={{ position: 'relative', aspectRatio: '16 / 10' }}>
        <Skeleton variant="overlay" animation="wave" />
      </Box>
      <Box sx={{ px: 1.5, py: 1.25 }}>
        <Skeleton variant="text" level="title-sm" width="60%" />
        <Skeleton variant="text" level="body-xs" width="80%" />
        <Skeleton variant="text" level="body-xs" width="50%" />
      </Box>
    </Box>
  );
}
