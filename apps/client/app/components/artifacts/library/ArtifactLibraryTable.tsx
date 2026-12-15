import React from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import { Box, Chip, IconButton, Skeleton, Table, Tooltip, Typography } from '@mui/joy';
import type { ArtifactListItem } from '@bike4mind/common';
import LinkIcon from '@mui/icons-material/Link';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import PublishIcon from '@mui/icons-material/Publish';
import { ArtifactThumbnail } from '@client/app/components/common/ArtifactThumbnail';
import { ArtifactActionsMenu } from './ArtifactActionsMenu';
import { ArtifactSourceLine, getArtifactSourceLink } from './ArtifactSourceLine';
import { ArtifactStatusBadge } from './ArtifactStatusBadge';
import { formatArtifactDate, getArtifactTypeLabel } from './artifactLibraryFormat';
import { displayTitle, type ArtifactActions, type ArtifactActionTarget } from './useArtifactActions';

/** Below this the table keeps only title, status and the menu. */
const MOBILE = '@media (max-width: 599.95px)';
const hideOnMobile = { [MOBILE]: { display: 'none' } } as const;

/** Lifted above the row's stretched link, so these stay clickable on their own. */
const aboveRowLink = { position: 'relative', zIndex: 1 } as const;

export function toActionTarget(artifact: ArtifactListItem): ArtifactActionTarget {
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

function RowActions({ artifact, actions }: { artifact: ArtifactListItem; actions: ArtifactActions }) {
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
  '& th': { fontSize: 'xs', fontWeight: 600, color: 'text.tertiary', whiteSpace: 'nowrap' },
  '& td': { verticalAlign: 'middle' },
  '& tbody tr': { position: 'relative' },
  '& tbody tr:hover, & tbody tr:focus-within': { bgcolor: 'background.level1' },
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
      <th style={{ width: 120 }} aria-label="Actions" />
    </tr>
  );
}

export type ArtifactLibraryTableProps = {
  artifacts: ArtifactListItem[];
  actions: ArtifactActions;
};

/** The list view: one row per artifact, the whole row a link to its page. */
export function ArtifactLibraryTable({ artifacts, actions }: ArtifactLibraryTableProps) {
  return (
    <Table hoverRow={false} sx={tableSx} data-testid="artifact-library-table">
      <thead>
        <HeaderRow />
      </thead>
      <tbody>
        {artifacts.map(artifact => (
          <tr key={artifact.id} data-testid={`artifact-library-row-${artifact.id}`}>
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
                    sx={{
                      display: 'block',
                      color: 'text.primary',
                      textDecoration: 'none',
                      // Stretched link: the whole row opens the artifact, and stays one tab stop.
                      '&::after': { content: '""', position: 'absolute', inset: 0 },
                      '&:focus-visible': { outline: 'none' },
                      '&:focus-visible::after': {
                        outline: '2px solid',
                        outlineColor: 'focusVisible',
                        outlineOffset: '-2px',
                      },
                    }}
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
