import React from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import { Box, Chip, IconButton, Skeleton, Table, Tooltip, Typography } from '@mui/joy';
import type { ArtifactListArtifactRow, ArtifactListItem, ArtifactListPageRow } from '@bike4mind/common';
import LinkIcon from '@mui/icons-material/Link';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import PublishIcon from '@mui/icons-material/Publish';
import { ArtifactThumbnail } from '@client/app/components/common/ArtifactThumbnail';
import { ArtifactActionsMenu } from './ArtifactActionsMenu';
import { ArtifactSourceLine, getArtifactSourceLink } from './ArtifactSourceLine';
import { ArtifactStatusBadge } from './ArtifactStatusBadge';
import { formatArtifactDate, getArtifactTypeLabel } from './artifactLibraryFormat';
import {
  ArtifactPageActionsMenu,
  PageSourceLine,
  PageThumbnail,
  pageActionTarget,
  pageLiveHref,
} from './ArtifactPageRow';
import { displayTitle, type ArtifactActions, type ArtifactActionTarget } from './useArtifactActions';

/** Below this the table keeps only title, status and the menu. */
const MOBILE = '@media (max-width: 599.95px)';
const hideOnMobile = { [MOBILE]: { display: 'none' } } as const;

/** Lifted above the row's stretched link, so these stay clickable on their own. */
const aboveRowLink = { position: 'relative', zIndex: 1 } as const;

export function toActionTarget(artifact: ArtifactListArtifactRow): ArtifactActionTarget {
  return {
    id: artifact.id,
    title: artifact.title,
    type: artifact.type,
    versionCount: artifact.version ?? 1,
    live: artifact.live
      ? { url: artifact.live.url, viewCount: artifact.live.viewCount, liveCount: artifact.live.liveCount }
      : null,
  };
}

export function ArtifactTypeChip({ type }: { type: string }) {
  return (
    <Chip size="sm" variant="outlined" color="neutral">
      {getArtifactTypeLabel(type)}
    </Chip>
  );
}

/** Copy and open the live page: the hover actions every live row shows. */
function LiveQuickActions({
  target,
  title,
  actions,
  stop,
}: {
  target: ArtifactActionTarget;
  title: string;
  actions: ArtifactActions;
  stop: (run: () => void) => (event: React.MouseEvent) => void;
}) {
  return (
    <>
      <Tooltip title="Copy live link" size="sm">
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label={`Copy live link for ${title}`}
          onClick={stop(() => void actions.copyLiveLink(target))}
        >
          <LinkIcon />
        </IconButton>
      </Tooltip>
      <Tooltip title="Open live page" size="sm">
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label={`Open live page for ${title}`}
          onClick={stop(() => actions.openLivePage(target))}
        >
          <OpenInNewIcon />
        </IconButton>
      </Tooltip>
    </>
  );
}

const stopAndRun = (run: () => void) => (event: React.MouseEvent) => {
  event.preventDefault();
  event.stopPropagation();
  run();
};

function PageRowActions({ row, actions }: { row: ArtifactListPageRow; actions: ArtifactActions }) {
  return (
    <Box sx={{ display: 'flex', gap: 0.25, justifyContent: 'flex-end', ...aboveRowLink }}>
      <Box className="artifact-row-quick-actions" sx={{ display: 'flex', gap: 0.25, [MOBILE]: { display: 'none' } }}>
        <LiveQuickActions
          target={pageActionTarget(row)}
          title={displayTitle(row.title)}
          actions={actions}
          stop={stopAndRun}
        />
      </Box>
      <ArtifactPageActionsMenu row={row} actions={actions} data-testid={`artifact-row-menu-${row.id}`} />
    </Box>
  );
}

function RowActions({ artifact, actions }: { artifact: ArtifactListArtifactRow; actions: ArtifactActions }) {
  const target = toActionTarget(artifact);
  const title = displayTitle(artifact.title);
  const stop = (run: () => void) => (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    run();
  };
  return (
    <Box sx={{ display: 'flex', gap: 0.25, justifyContent: 'flex-end', ...aboveRowLink }}>
      <Box className="artifact-row-quick-actions" sx={{ display: 'flex', gap: 0.25, [MOBILE]: { display: 'none' } }}>
        {artifact.live ? (
          <LiveQuickActions target={target} title={title} actions={actions} stop={stop} />
        ) : (
          <Tooltip title="Publish" size="sm">
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label={`Publish ${title}`}
              onClick={stop(() => void actions.publish(target))}
            >
              <PublishIcon />
            </IconButton>
          </Tooltip>
        )}
      </Box>
      <ArtifactActionsMenu
        target={target}
        actions={actions}
        sourceLink={getArtifactSourceLink(artifact)}
        placement="row"
        data-testid={`artifact-row-menu-${artifact.id}`}
      />
    </Box>
  );
}

const tableSx = {
  '--TableCell-paddingX': '12px',
  '--TableCell-height': '52px',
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
  '& th': { fontSize: 'xs', fontWeight: 600, color: 'text.tertiary', whiteSpace: 'nowrap' },
  '& td': { verticalAlign: 'middle' },
  '& tbody tr': { position: 'relative' },
  '& tbody tr:not(.artifact-library-group):hover, & tbody tr:not(.artifact-library-group):focus-within': {
    bgcolor: 'background.level1',
  },
  // Quick actions show on hover or keyboard focus; the menu button is always there.
  '& .artifact-row-quick-actions': { opacity: 0 },
  '& tbody tr:hover .artifact-row-quick-actions, & tbody tr:focus-within .artifact-row-quick-actions': { opacity: 1 },
  '@media (hover: none)': { '& .artifact-row-quick-actions': { opacity: 1 } },
} as const;

function HeaderRow() {
  return (
    <tr>
      <th>Title</th>
      <th style={{ width: 130 }}>Status</th>
      <Box component="th" sx={{ width: 90, ...hideOnMobile }}>
        Type
      </Box>
      <Box component="th" sx={{ width: 80, textAlign: 'right', ...hideOnMobile }}>
        Versions
      </Box>
      <Box component="th" sx={{ width: 70, textAlign: 'right', ...hideOnMobile }}>
        Views
      </Box>
      <Box component="th" sx={{ width: 110, ...hideOnMobile }}>
        Updated
      </Box>
      {/* The quick actions are hidden on a phone, leaving only the menu button. */}
      <Box component="th" sx={{ width: 120, [MOBILE]: { width: 44 } }} aria-label="Actions" />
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

const COLUMN_COUNT = 7;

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
      <Box
        component="td"
        colSpan={COLUMN_COUNT}
        sx={{
          fontSize: 'xs',
          fontWeight: 600,
          letterSpacing: '0.04em',
          color: 'text.tertiary',
          bgcolor: 'background.level1',
          '--TableCell-height': '30px',
        }}
      >
        {group === 'live' ? 'LIVE' : 'NOT PUBLISHED'} {'\u00b7'} {count.toLocaleString()}
      </Box>
    </tr>
  );
}

function ArtifactRow({ artifact, actions }: { artifact: ArtifactListArtifactRow; actions: ArtifactActions }) {
  return (
    <tr data-testid={`artifact-library-row-${artifact.id}`}>
      <td>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0 }}>
          <Box sx={hideOnMobile}>
            <ArtifactThumbnail
              publicId={artifact.live?.publicId ?? artifact.id}
              title={artifact.title}
              thumbnailUrl={artifact.live?.thumbnailUrl ?? undefined}
              size={26}
            />
          </Box>
          <Box sx={{ minWidth: 0 }}>
            <Typography
              level="title-sm"
              noWrap
              component={RouterLink}
              to={`/artifacts/${artifact.id}`}
              data-testid="artifact-library-item-link"
              sx={stretchedLinkSx}
            >
              {displayTitle(artifact.title)}
            </Typography>
            <Typography level="body-xs" textColor="text.tertiary" noWrap sx={{ display: 'block' }}>
              <Box component="span" sx={aboveRowLink}>
                <ArtifactSourceLine artifact={artifact} />
              </Box>
            </Typography>
          </Box>
        </Box>
      </td>
      <td>
        <ArtifactStatusBadge live={artifact.live} data-testid={`artifact-library-status-${artifact.id}`} />
      </td>
      <Box component="td" sx={hideOnMobile}>
        <ArtifactTypeChip type={artifact.type} />
      </Box>
      <Box component="td" sx={{ textAlign: 'right', ...hideOnMobile }}>
        <Typography level="body-sm">{artifact.version ?? 1}</Typography>
      </Box>
      <Box component="td" sx={{ textAlign: 'right', ...hideOnMobile }}>
        <Typography level="body-sm" textColor={artifact.live ? undefined : 'text.tertiary'}>
          {artifact.live ? artifact.live.viewCount.toLocaleString() : '\u2013'}
        </Typography>
      </Box>
      <Box component="td" sx={hideOnMobile}>
        <Typography level="body-sm" textColor="text.secondary" noWrap>
          {formatArtifactDate(artifact.updatedAt)}
        </Typography>
      </Box>
      <td>
        <RowActions artifact={artifact} actions={actions} />
      </td>
    </tr>
  );
}

function PageRow({ row, actions }: { row: ArtifactListPageRow; actions: ArtifactActions }) {
  return (
    <tr data-testid={`artifact-library-row-page-${row.page.publicId}`}>
      <td>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0 }}>
          <Box sx={hideOnMobile}>
            <PageThumbnail row={row} size={26} />
          </Box>
          <Box sx={{ minWidth: 0 }}>
            {/* No detail page for a reply or file: the title opens the live page. */}
            <Typography
              level="title-sm"
              noWrap
              component="a"
              href={pageLiveHref(row)}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="artifact-library-item-link"
              sx={stretchedLinkSx}
            >
              {displayTitle(row.title)}
            </Typography>
            <Typography level="body-xs" textColor="text.tertiary" noWrap sx={{ display: 'block' }}>
              <Box component="span" sx={aboveRowLink}>
                <PageSourceLine row={row} />
              </Box>
            </Typography>
          </Box>
        </Box>
      </td>
      <td>
        <ArtifactStatusBadge live={row.live} data-testid={`artifact-library-status-${row.id}`} />
      </td>
      <Box component="td" sx={hideOnMobile}>
        <ArtifactTypeChip type={row.type} />
      </Box>
      <Box component="td" sx={{ textAlign: 'right', ...hideOnMobile }}>
        <Typography level="body-sm" textColor="text.tertiary">
          {'\u2013'}
        </Typography>
      </Box>
      <Box component="td" sx={{ textAlign: 'right', ...hideOnMobile }}>
        <Typography level="body-sm">{row.live.viewCount.toLocaleString()}</Typography>
      </Box>
      <Box component="td" sx={hideOnMobile}>
        <Typography level="body-sm" textColor="text.secondary" noWrap>
          {formatArtifactDate(row.updatedAt)}
        </Typography>
      </Box>
      <td>
        <PageRowActions row={row} actions={actions} />
      </td>
    </tr>
  );
}

/** The list view: one row per artifact or live page, the whole row a link to it. */
export function ArtifactLibraryTable({ artifacts, actions, groups }: ArtifactLibraryTableProps) {
  const firstNotLive = artifacts.findIndex(item => item.live === null);
  return (
    <Table hoverRow={false} sx={tableSx} data-testid="artifact-library-table">
      <thead>
        <HeaderRow />
      </thead>
      <tbody>
        {artifacts.map((item, index) => (
          <React.Fragment key={`${item.rowKind}:${item.id}`}>
            {groups && index === 0 && item.live !== null && <GroupHeaderRow group="live" count={groups.live} />}
            {groups && index === firstNotLive && <GroupHeaderRow group="not-published" count={groups.notPublished} />}
            {item.rowKind === 'page' ? (
              <PageRow row={item} actions={actions} />
            ) : (
              <ArtifactRow artifact={item} actions={actions} />
            )}
          </React.Fragment>
        ))}
      </tbody>
    </Table>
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
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
                <Skeleton variant="rectangular" width={26} height={26} sx={{ borderRadius: 'sm', ...hideOnMobile }} />
                <Box sx={{ flex: 1 }}>
                  <Skeleton variant="text" level="title-sm" width="55%" />
                  <Skeleton variant="text" level="body-xs" width="35%" />
                </Box>
              </Box>
            </td>
            <td>
              <Skeleton variant="rectangular" width={84} height={22} sx={{ borderRadius: 'xl' }} />
            </td>
            <Box component="td" sx={hideOnMobile}>
              <Skeleton variant="rectangular" width={48} height={22} sx={{ borderRadius: 'xl' }} />
            </Box>
            <Box component="td" sx={hideOnMobile} />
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
