import { memo, useRef, useState, type KeyboardEvent } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Skeleton from '@mui/joy/Skeleton';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { useNearViewport } from '../ArtifactThumbnail';
import { sourceLine, typeLabel } from '../artifactLibrary';
import { ExternalLinkIcon, LinkIcon } from '../icons';
import { ArtifactCardMenu, menuShortcut } from './ArtifactMenu';
import { ArtifactPreview, useCardPreview } from './ArtifactPreview';
import { AccessStatus } from './artifactLive';
import { relativeAge } from './artifactFormat';
import { menuHandlers, type ArtifactItemProps } from './artifactItem';
import type { PeekHandlers } from './PeekCard';
import { toTarget } from './useArtifactActions';

const TABLE_COLUMNS = 'minmax(0, 1fr) 140px 76px 70px 84px 96px';
// Beside the 420px pane there is no room for the detail columns; the pane shows them instead.
const TABLE_COLUMNS_COMPACT = 'minmax(0, 1fr) 120px 96px';
/** The list squeezed by the pane in a small window: only the name and the menu keep their columns. */
const NARROW_TABLE = '@container artifacts-table (max-width: 440px)';
export const tableContainerSx = { containerType: 'inline-size', containerName: 'artifacts-table' } as const;
const hiddenWhenNarrow = { [NARROW_TABLE]: { display: 'none' } } as const;
const shownWhenNarrow = { display: 'none', [NARROW_TABLE]: { display: 'block' } } as const;
const rowGridSx = (compact: boolean) => ({
  display: 'grid',
  gridTemplateColumns: compact ? TABLE_COLUMNS_COMPACT : TABLE_COLUMNS,
  columnGap: 1.5,
  alignItems: 'center',
  px: 1.5,
  ...(compact ? { [NARROW_TABLE]: { gridTemplateColumns: 'minmax(0, 1fr) auto' } } : {}),
});
const CELL_END = { justifySelf: 'end', textAlign: 'right' } as const;
const ROW_SELECTOR = '[data-testid="artifacts-place-card"]';

const headingSx = { fontSize: 11, letterSpacing: '0.06em', textTransform: 'uppercase' } as const;

export function TableHeader({ compact }: { compact: boolean }) {
  const heading = (label: string, end = false) => (
    <Typography level="body-xs" textColor="text.tertiary" sx={{ ...headingSx, ...(end ? CELL_END : {}) }}>
      {label}
    </Typography>
  );
  return (
    <Box
      role="row"
      sx={{
        ...rowGridSx(compact),
        py: 1,
        borderBottom: '1px solid',
        borderColor: 'divider',
      }}
      data-testid="artifacts-place-table-head"
    >
      {heading('Name')}
      <Box sx={compact ? hiddenWhenNarrow : undefined}>{heading('Status')}</Box>
      {!compact && (
        <>
          {heading('Type')}
          {heading('Views', true)}
          {heading('Updated')}
        </>
      )}
      <Box />
    </Box>
  );
}

/** `LIVE - 22`: keeps live-first readable when All mixes both. */
export function GroupHeading({ label, count, testId }: { label: string; count: number | undefined; testId: string }) {
  return (
    <Box
      role="row"
      sx={{ px: 1.5, pt: 1.5, pb: 0.75, borderBottom: '1px solid', borderColor: 'divider' }}
      data-testid={testId}
    >
      <Typography role="rowheader" level="body-xs" textColor="text.tertiary" sx={headingSx}>
        {count === undefined ? label : `${label} \u00b7 ${count}`}
      </Typography>
    </Box>
  );
}

function moveFocus(row: HTMLElement, step: 1 | -1) {
  const table = row.closest('[role="table"]');
  if (!table) return;
  const rows = [...table.querySelectorAll<HTMLElement>(ROW_SELECTOR)];
  const next = rows[rows.indexOf(row) + step];
  next?.focus();
}

/**
 * One artifact as a quiet table row: its real thumbnail (hover it to peek), the title over where it
 * came from, a dot-and-word status, plain type, views and a relative age, with the row actions on
 * hover or focus. Keyboard: Enter opens, Space pins the peek, arrows move between rows (a pinned
 * peek follows), C copies the live link and R renames. Memoized because a keystroke in the search
 * re-renders the place.
 */
export const ArtifactRow = memo(function ArtifactRow({
  summary,
  selected,
  mode,
  compact,
  actions,
  body,
  onNear,
  scroller,
  peeking,
  peek,
  onSelect,
  onExpand,
  onOpenInChat,
  onPublish,
  onPageSettings,
  onShowInTown,
}: ArtifactItemProps & { compact: boolean; peeking: boolean; peek: PeekHandlers }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const thumb = useRef<HTMLDivElement>(null);
  const near = useNearViewport(thumb, scroller);
  const target = toTarget(summary);
  const live = target.live;
  const handlers = menuHandlers(summary, target, {
    actions,
    onSelect,
    onOpenInChat,
    onPublish,
    onPageSettings,
    onShowInTown,
  });
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

  const image = useCardPreview(summary, near, onNear);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      onSelect(summary);
    } else if (event.key === ' ') {
      event.preventDefault();
      if (thumb.current) peek.togglePin(summary.id, thumb.current);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(event.currentTarget, event.key === 'ArrowDown' ? 1 : -1);
    } else {
      const run = menuShortcut(event.key, live !== null, handlers);
      if (!run) return;
      event.preventDefault();
      run();
    }
  };

  return (
    <Box
      role="row"
      tabIndex={0}
      aria-selected={selected}
      onClick={() => onSelect(summary)}
      onDoubleClick={() => onExpand(summary)}
      onKeyDown={onKeyDown}
      onFocus={event => {
        if (event.target === event.currentTarget && thumb.current) peek.follow(summary.id, thumb.current);
      }}
      // Shift+F10 and the context-menu key reach here as `contextmenu`, on the focused row.
      onContextMenu={event => {
        event.preventDefault();
        setMenuOpen(true);
      }}
      data-testid="artifacts-place-card"
      data-artifact-id={summary.id}
      sx={theme => ({
        ...rowGridSx(compact),
        py: 0.75,
        minWidth: 0,
        cursor: 'pointer',
        borderBottom: '1px solid',
        borderColor: 'divider',
        bgcolor: selected ? 'primary.softBg' : undefined,
        '&:hover': { bgcolor: selected ? 'primary.softBg' : 'neutral.plainHoverBg' },
        '&:hover .artifacts-place-row-quick, &:focus-within .artifacts-place-row-quick, &:hover .artifacts-place-card-more':
          { opacity: 1 },
        [theme.focus.selector]: theme.focus.default,
      })}
    >
      <Stack direction="row" spacing={1.25} alignItems="center" sx={{ minWidth: 0 }}>
        <Box
          ref={thumb}
          onMouseEnter={event => peek.hoverStart(summary.id, event.currentTarget)}
          onMouseLeave={peek.hoverEnd}
          data-testid="artifacts-place-card-thumb"
          data-peeking={peeking ? 'true' : 'false'}
          sx={theme => ({
            position: 'relative',
            width: 56,
            height: 36,
            flexShrink: 0,
            overflow: 'hidden',
            borderRadius: 'sm',
            border: '1px solid',
            borderColor: 'divider',
            bgcolor: 'background.level1',
            cursor: 'zoom-in',
            transition: 'transform 180ms cubic-bezier(.2,.9,.3,1.3), box-shadow 180ms',
            ...(peeking
              ? { transform: 'scale(1.12)', boxShadow: `0 0 0 2px ${theme.vars.palette.primary.outlinedBorder}` }
              : {}),
            '@media (prefers-reduced-motion: reduce)': { transition: 'none', transform: 'none' },
          })}
        >
          <ArtifactPreview summary={summary} body={body} image={image} near={near} mode={mode} avatarSize={22} />
        </Box>
        <Box sx={{ minWidth: 0 }}>
          <Typography level="title-sm" noWrap title={summary.title} data-testid="artifacts-place-card-title">
            {summary.title}
          </Typography>
          <Typography
            level="body-xs"
            textColor="text.tertiary"
            noWrap
            sx={compact ? hiddenWhenNarrow : undefined}
            data-testid="artifacts-place-card-source"
          >
            {sourceLine(summary.source)}
          </Typography>
          {compact && (
            <Box sx={shownWhenNarrow}>
              <AccessStatus live={summary.live} testId="artifacts-place-card-status-narrow" dense />
            </Box>
          )}
        </Box>
      </Stack>
      <Box sx={{ minWidth: 0, ...(compact ? hiddenWhenNarrow : {}) }}>
        <AccessStatus live={summary.live} testId="artifacts-place-card-status" />
      </Box>
      {!compact && (
        <>
          <Typography level="body-sm" textColor="text.secondary" noWrap data-testid="artifacts-place-card-type">
            {typeLabel(summary.type)}
          </Typography>
          <Typography level="body-sm" sx={CELL_END} data-testid="artifacts-place-card-views">
            {live ? live.viewCount.toLocaleString() : '\u2014'}
          </Typography>
          <Typography level="body-sm" textColor="text.tertiary" noWrap data-testid="artifacts-place-card-updated">
            {relativeAge(summary.updatedAt)}
          </Typography>
        </>
      )}
      <Stack
        direction="row"
        spacing={0.25}
        alignItems="center"
        justifyContent="flex-end"
        onClick={stop}
        onDoubleClick={stop}
        onKeyDown={stop}
      >
        <Stack
          direction="row"
          spacing={0.25}
          className="artifacts-place-row-quick"
          sx={{
            opacity: selected || menuOpen ? 1 : 0,
            transition: 'opacity 120ms',
            '&:focus-within': { opacity: 1 },
            ...(compact ? hiddenWhenNarrow : {}),
          }}
        >
          {live ? (
            <>
              <Tooltip title="Copy link" size="sm">
                <IconButton
                  size="sm"
                  variant="plain"
                  color="neutral"
                  aria-label={`Copy live link for ${summary.title}`}
                  onClick={() => actions.copyLiveLink(target)}
                  data-testid="artifacts-place-row-copy-btn"
                >
                  <LinkIcon />
                </IconButton>
              </Tooltip>
              <Tooltip title="Open" size="sm">
                <IconButton
                  size="sm"
                  variant="plain"
                  color="neutral"
                  aria-label={`Open live page for ${summary.title}`}
                  onClick={() => actions.openLivePage(target)}
                  data-testid="artifacts-place-row-open-btn"
                >
                  <ExternalLinkIcon />
                </IconButton>
              </Tooltip>
            </>
          ) : (
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              onClick={() => onPublish(summary)}
              data-testid="artifacts-place-row-publish-btn"
            >
              Publish
            </Button>
          )}
        </Stack>
        <ArtifactCardMenu
          inline
          open={menuOpen}
          onOpenChange={setMenuOpen}
          title={summary.title}
          selected={selected}
          live={live !== null}
          handlers={handlers}
        />
      </Stack>
    </Box>
  );
});

/** A loading row the same height as a real one. */
export function ListSkeletonRow({ compact }: { compact: boolean }) {
  return (
    <Box
      role="row"
      sx={{
        ...rowGridSx(compact),
        py: 0.75,
        borderBottom: '1px solid',
        borderColor: 'divider',
      }}
      data-testid="artifacts-place-skeleton-row"
    >
      <Stack direction="row" spacing={1.25} alignItems="center" sx={{ minWidth: 0 }}>
        <Skeleton variant="rectangular" width={56} height={36} sx={{ borderRadius: 'sm', flexShrink: 0 }} />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Skeleton variant="text" level="title-sm" width="55%" />
          <Skeleton variant="text" level="body-xs" width="35%" />
        </Box>
      </Stack>
      <Skeleton variant="text" level="body-sm" width="70%" sx={compact ? hiddenWhenNarrow : undefined} />
      {!compact && (
        <>
          <Skeleton variant="text" level="body-sm" width="60%" />
          <Skeleton variant="text" level="body-sm" width="60%" sx={CELL_END} />
          <Skeleton variant="text" level="body-sm" width="70%" />
        </>
      )}
      <Box />
    </Box>
  );
}
