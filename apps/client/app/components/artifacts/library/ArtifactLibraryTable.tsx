import React from 'react';
import { Box, Skeleton, Table, Typography } from '@mui/joy';
import type { ArtifactListItem } from '@bike4mind/common';
import { ArtifactPeekCard } from './ArtifactPeekCard';
import { RowMenu, RowQuickActions } from './ArtifactRowActions';
import { RowSourceLine, rowTitleLinkProps } from './ArtifactRowTitle';
import { ArtifactStatusBadge } from './ArtifactStatusBadge';
import { RowPreview } from './artifactRowPreview';
import { formatRelativeDate, getArtifactTypeLabel } from './artifactLibraryFormat';
import { usePrefersReducedMotion } from './usePrefersReducedMotion';
import { useThumbnailPeek, type ThumbnailPeek } from './useThumbnailPeek';
import { displayTitle, type ArtifactActions } from './useArtifactActions';

/** Below this the table keeps only title, status and the menu. */
const MOBILE = '@media (max-width: 599.95px)';
const hideOnMobile = { [MOBILE]: { display: 'none' } } as const;

/** Lifted above the row's stretched link, so these stay clickable on their own. */
const aboveRowLink = { position: 'relative', zIndex: 1 } as const;

const THUMB_WIDTH = 56;
const THUMB_HEIGHT = 36;

const rowKey = (item: ArtifactListItem) => `${item.rowKind}:${item.id}`;

const tableSx = {
  '--TableCell-paddingX': '12px',
  '--TableCell-height': '56px',
  '--TableCell-borderColor': 'var(--joy-palette-divider)',
  tableLayout: 'auto',
  // A zero max-width title column takes the leftover width and truncates a long title instead of
  // pushing the menu off screen; fixed layout would instead split the width over the group header's
  // colSpan, columns hidden on a phone included. The min-width keeps a title readable where the
  // other columns would take all of a narrow tablet.
  '& thead th:first-of-type, & tbody tr:not(.artifact-library-group) > td:first-of-type': {
    width: '100%',
    maxWidth: 0,
    minWidth: 160,
    [MOBILE]: { minWidth: 0 },
  },
  '& thead th': {
    height: 38,
    verticalAlign: 'middle',
    fontSize: 'xs',
    fontWeight: 600,
    color: 'text.tertiary',
    whiteSpace: 'nowrap',
    textTransform: 'uppercase',
    letterSpacing: '0.05em',
  },
  '& td': { verticalAlign: 'middle' },
  '& tbody tr': { position: 'relative' },
  '& tbody tr:not(.artifact-library-group):hover, & tbody tr:not(.artifact-library-group):focus-within': {
    bgcolor: 'background.level1',
  },
  // Row actions show on hover or keyboard focus, and stay while their menu is open.
  '& .artifact-row-actions': { opacity: 0, transition: 'opacity 120ms' },
  '& tbody tr:hover .artifact-row-actions, & tbody tr:focus-within .artifact-row-actions, & .artifact-row-actions:has([aria-expanded="true"])':
    { opacity: 1 },
  '@media (hover: none)': { '& .artifact-row-actions': { opacity: 1 } },
} as const;

function HeaderRow() {
  return (
    <tr>
      <th>Name</th>
      <th style={{ width: '9.375rem' }}>Status</th>
      <Box component="th" sx={{ width: 90, ...hideOnMobile }}>
        Type
      </Box>
      <Box component="th" sx={{ width: 80, '&&': { textAlign: 'right' }, ...hideOnMobile }}>
        Views
      </Box>
      <Box component="th" sx={{ width: 100, ...hideOnMobile }}>
        Updated
      </Box>
      {/* The quick actions are hidden on a phone, leaving only the menu button. */}
      <Box component="th" sx={{ width: 112, [MOBILE]: { width: 44 } }} aria-label="Actions" />
    </tr>
  );
}

export type ArtifactLibraryTableProps = {
  artifacts: ArtifactListItem[];
  actions: ArtifactActions;
  /**
   * Group sizes for the `LIVE \u00b7 N` / `NOT PUBLISHED \u00b7 N` header rows, shown in the All view
   * only. A header shows once its group has a loaded row.
   */
  groups?: { live: number; notPublished: number };
};

const groupCellSx = {
  '&&': { height: 34 },
  fontSize: 'xs',
  fontWeight: 600,
  letterSpacing: '0.06em',
  color: 'text.tertiary',
} as const;

const stretchedLinkSx = {
  display: 'block',
  color: 'text.primary',
  textDecoration: 'none',
  // Stretched link: the whole row opens it, and stays one tab stop.
  '&::after': { content: '""', position: 'absolute', inset: 0 },
  '&:focus-visible': { outline: 'none' },
  '&:focus-visible::after': {
    outline: '2px solid',
    outlineColor: 'focusVisible',
    outlineOffset: '-2px',
  },
} as const;

/** Not focusable and not a row to assistive tech: it only labels the rows below it. */
function GroupHeaderRow({ group, count }: { group: 'live' | 'not-published'; count: number }) {
  return (
    <tr role="presentation" data-testid={`artifact-library-group-${group}`} className="artifact-library-group">
      {/* Two cells: a phone shows three columns, and a wider span would add empty ones to its fixed layout. */}
      <Box component="td" colSpan={3} sx={groupCellSx}>
        {group === 'live' ? 'LIVE' : 'NOT PUBLISHED'} {'\u00b7'} {count.toLocaleString()}
      </Box>
      <Box component="td" colSpan={3} aria-hidden sx={{ ...groupCellSx, ...hideOnMobile }} />
    </tr>
  );
}

/** The 56x36 thumbnail. Hovering it for 250ms opens the peek card; a click opens the row like the title does. */
function RowThumbnail({
  item,
  peek,
  peeking,
  reducedMotion,
}: {
  item: ArtifactListItem;
  peek: ThumbnailPeek;
  peeking: boolean;
  reducedMotion: boolean;
}) {
  const key = rowKey(item);
  return (
    <Box
      data-peek-anchor
      data-peeking={peeking}
      data-testid={`artifact-library-thumb-${item.id}`}
      onMouseEnter={event => peek.hoverStart(key, event.currentTarget)}
      onMouseLeave={() => peek.hoverEnd(key)}
      onClick={event => event.currentTarget.closest('tr')?.querySelector<HTMLAnchorElement>('[data-row-link]')?.click()}
      sx={{
        ...aboveRowLink,
        ...hideOnMobile,
        width: THUMB_WIDTH,
        height: THUMB_HEIGHT,
        flex: 'none',
        borderRadius: 'sm',
        overflow: 'hidden',
        border: '1px solid',
        borderColor: 'divider',
        cursor: 'pointer',
        transition: reducedMotion ? 'none' : 'transform 180ms cubic-bezier(.2,.9,.3,1.3), box-shadow 180ms',
        '&:hover, &[data-peeking="true"]': {
          transform: reducedMotion ? 'none' : 'scale(1.12)',
          boxShadow: '0 0 0 2px var(--joy-palette-primary-500)',
        },
      }}
    >
      <RowPreview item={item} size="fill" glyphSize={18} />
    </Box>
  );
}

function LibraryRow({
  item,
  actions,
  peek,
  peeking,
  reducedMotion,
}: {
  item: ArtifactListItem;
  actions: ArtifactActions;
  peek: ThumbnailPeek;
  peeking: boolean;
  reducedMotion: boolean;
}) {
  const isPage = item.rowKind === 'page';
  return (
    <tr
      data-testid={isPage ? `artifact-library-row-page-${item.page.publicId}` : `artifact-library-row-${item.id}`}
      data-peek-key={rowKey(item)}
    >
      <td>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
          <RowThumbnail item={item} peek={peek} peeking={peeking} reducedMotion={reducedMotion} />
          <Box sx={{ minWidth: 0 }}>
            <Typography
              level="title-sm"
              noWrap
              {...rowTitleLinkProps(item)}
              data-row-link
              data-testid="artifact-library-item-link"
              sx={stretchedLinkSx}
            >
              {displayTitle(item.title)}
            </Typography>
            <Typography level="body-xs" textColor="text.tertiary" noWrap sx={{ display: 'block' }}>
              <Box component="span" sx={aboveRowLink}>
                <RowSourceLine item={item} />
              </Box>
            </Typography>
          </Box>
        </Box>
      </td>
      <td>
        <ArtifactStatusBadge live={item.live} data-testid={`artifact-library-status-${item.id}`} />
      </td>
      <Box component="td" sx={hideOnMobile}>
        <Typography level="body-sm" textColor="text.secondary">
          {getArtifactTypeLabel(item.type)}
        </Typography>
      </Box>
      <Box component="td" sx={{ textAlign: 'right', ...hideOnMobile }}>
        <Typography level="body-sm" textColor={item.live ? 'text.secondary' : 'text.tertiary'}>
          {item.live ? item.live.viewCount.toLocaleString() : '\u2013'}
        </Typography>
      </Box>
      <Box component="td" sx={hideOnMobile}>
        <Typography level="body-sm" textColor="text.tertiary" noWrap>
          {formatRelativeDate(item.updatedAt)}
        </Typography>
      </Box>
      <td>
        <Box
          className="artifact-row-actions"
          sx={{ display: 'flex', gap: 0.25, justifyContent: 'flex-end', ...aboveRowLink }}
        >
          <Box sx={{ display: 'flex', gap: 0.25, [MOBILE]: { display: 'none' } }}>
            <RowQuickActions item={item} actions={actions} />
          </Box>
          <RowMenu item={item} actions={actions} />
        </Box>
      </td>
    </tr>
  );
}

/**
 * Space pins the focused row's peek card (or closes it), and the arrow keys move between rows with a
 * pinned card following. Only from a row's title link, so the buttons and menus keep their keys.
 */
function useRowKeyboard(peek: ThumbnailPeek) {
  const rowParts = (link: Element | null | undefined) => {
    const row = link?.closest<HTMLElement>('tr[data-peek-key]');
    const anchor = row?.querySelector<HTMLElement>('[data-peek-anchor]');
    return row?.dataset.peekKey && anchor ? { key: row.dataset.peekKey, anchor } : null;
  };
  return (event: React.KeyboardEvent<HTMLElement>) => {
    const link = event.target as HTMLElement;
    if (!link.matches('[data-row-link]')) return;
    if (event.key === ' ') {
      const parts = rowParts(link);
      if (!parts) return;
      event.preventDefault();
      peek.togglePin(parts.key, parts.anchor);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const links = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-row-link]'));
    const next = links[links.indexOf(link) + (event.key === 'ArrowDown' ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
    const parts = rowParts(next);
    if (parts) peek.follow(parts.key, parts.anchor);
  };
}

/** The list view: one row per artifact or live page, the whole row a link to it, with a hover peek. */
export function ArtifactLibraryTable({ artifacts, actions, groups }: ArtifactLibraryTableProps) {
  const peek = useThumbnailPeek();
  const reducedMotion = usePrefersReducedMotion();
  const onKeyDown = useRowKeyboard(peek);
  const firstNotLive = artifacts.findIndex(item => item.live === null);
  const peekItem = peek.peek ? artifacts.find(item => rowKey(item) === peek.peek?.key) : undefined;
  return (
    <>
      <Table hoverRow={false} sx={tableSx} data-testid="artifact-library-table">
        <thead>
          <HeaderRow />
        </thead>
        <tbody onKeyDown={onKeyDown}>
          {artifacts.map((item, index) => (
            <React.Fragment key={rowKey(item)}>
              {groups && index === 0 && item.live !== null && <GroupHeaderRow group="live" count={groups.live} />}
              {groups && index === firstNotLive && <GroupHeaderRow group="not-published" count={groups.notPublished} />}
              <LibraryRow
                item={item}
                actions={actions}
                peek={peek}
                peeking={peek.peek?.key === rowKey(item)}
                reducedMotion={reducedMotion}
              />
            </React.Fragment>
          ))}
        </tbody>
      </Table>
      {peek.peek && peekItem && (
        <ArtifactPeekCard
          key={peek.peek.key}
          item={peekItem}
          anchor={peek.peek.anchor}
          pinned={peek.peek.pinned}
          reducedMotion={reducedMotion}
        />
      )}
    </>
  );
}

/** Six placeholder rows in the table's shape while the first page loads. */
export function ArtifactLibraryTableSkeleton() {
  return (
    <Table sx={tableSx} data-testid="artifact-library-loading">
      <thead>
        <HeaderRow />
      </thead>
      <tbody>
        {Array.from({ length: 6 }, (_, index) => (
          <tr key={index}>
            <td>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                <Skeleton
                  variant="rectangular"
                  width={THUMB_WIDTH}
                  height={THUMB_HEIGHT}
                  sx={{ borderRadius: 'sm', flex: 'none', ...hideOnMobile }}
                />
                <Box sx={{ flex: 1 }}>
                  <Skeleton variant="text" level="title-sm" width="55%" />
                  <Skeleton variant="text" level="body-xs" width="35%" />
                </Box>
              </Box>
            </td>
            <td>
              <Skeleton variant="text" level="body-sm" width={80} />
            </td>
            <Box component="td" sx={hideOnMobile}>
              <Skeleton variant="text" level="body-sm" width={40} />
            </Box>
            <Box component="td" sx={hideOnMobile} />
            <Box component="td" sx={hideOnMobile}>
              <Skeleton variant="text" level="body-sm" width={50} />
            </Box>
            <td />
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

export default ArtifactLibraryTable;
