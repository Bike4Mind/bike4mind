import React from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import { Box, Sheet, Skeleton, Typography } from '@mui/joy';
import type { ArtifactListItem } from '@bike4mind/common';
import { ArtifactThumbnail } from '@client/app/components/common/ArtifactThumbnail';
import { ArtifactActionsMenu } from './ArtifactActionsMenu';
import { ArtifactSourceLine, getArtifactSourceLink } from './ArtifactSourceLine';
import { ArtifactStatusBadge } from './ArtifactStatusBadge';
import { ArtifactTypeChip, toActionTarget } from './ArtifactLibraryTable';
import { formatArtifactDate } from './artifactLibraryFormat';
import { ArtifactPageActionsMenu, PageSourceLine, PageThumbnail, pageLiveHref } from './ArtifactPageRow';
import { displayTitle, type ArtifactActions } from './useArtifactActions';

/** Same dark backing the Live Artifacts cards give their badge, so it reads on any thumbnail. */
const BADGE_BACKING_SX = {
  position: 'absolute',
  top: 8,
  left: 8,
  p: '2px',
  borderRadius: 'md',
  bgcolor: '#15181c',
  border: '1px solid rgba(255, 255, 255, 0.16)',
} as const;

const gridSx = {
  listStyle: 'none',
  m: 0,
  p: 0,
  display: 'grid',
  gap: 2,
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(240px, 100%), 1fr))',
} as const;

const aboveCardLink = { position: 'relative', zIndex: 1 } as const;

function ArtifactCard({ artifact, actions }: { artifact: ArtifactListItem; actions: ArtifactActions }) {
  const isPage = artifact.rowKind === 'page';
  // A page row has no detail page, so its title opens the live page in a new tab.
  const titleLink = isPage
    ? { component: 'a' as const, href: pageLiveHref(artifact), target: '_blank', rel: 'noopener noreferrer' }
    : { component: RouterLink, to: `/artifacts/${artifact.id}` };
  return (
    <Sheet
      component="li"
      variant="outlined"
      data-testid={
        isPage ? `artifact-library-row-page-${artifact.page.publicId}` : `artifact-library-row-${artifact.id}`
      }
      sx={{
        position: 'relative',
        borderRadius: 'md',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        minWidth: 0,
        '&:hover, &:focus-within': { bgcolor: 'background.level1' },
      }}
    >
      <Box sx={{ position: 'relative', aspectRatio: '16 / 10', width: '100%', overflow: 'hidden' }}>
        {isPage ? (
          <PageThumbnail row={artifact} size="fill" />
        ) : (
          <ArtifactThumbnail
            publicId={artifact.live?.publicId ?? artifact.id}
            title={artifact.title}
            thumbnailUrl={artifact.live?.thumbnailUrl ?? undefined}
            size="fill"
          />
        )}
        <Box sx={{ ...BADGE_BACKING_SX, zIndex: 1 }}>
          <ArtifactStatusBadge live={artifact.live} data-testid={`artifact-library-status-${artifact.id}`} />
        </Box>
      </Box>
      <Box sx={{ p: 1.25, flex: 1, display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }}>
        <Typography
          level="title-sm"
          {...titleLink}
          data-testid="artifact-library-item-link"
          sx={{
            color: 'text.primary',
            textDecoration: 'none',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            overflowWrap: 'anywhere',
            '&::after': { content: '""', position: 'absolute', inset: 0 },
            '&:focus-visible': { outline: 'none' },
            '&:focus-visible::after': { outline: '2px solid', outlineColor: 'focusVisible', outlineOffset: '-2px' },
          }}
        >
          {displayTitle(artifact.title)}
        </Typography>
        <Box sx={{ mt: 'auto', display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
          <Typography level="body-xs" textColor="text.tertiary" noWrap sx={{ flex: 1, minWidth: 0 }}>
            <Box component="span" sx={aboveCardLink}>
              {isPage ? <PageSourceLine row={artifact} /> : <ArtifactSourceLine artifact={artifact} />}
            </Box>
            {' · '}
            {formatArtifactDate(artifact.updatedAt)}
          </Typography>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flex: 'none', ...aboveCardLink }}>
            <ArtifactTypeChip type={artifact.type} />
            {isPage ? (
              <ArtifactPageActionsMenu
                row={artifact}
                actions={actions}
                data-testid={`artifact-row-menu-${artifact.id}`}
              />
            ) : (
              <ArtifactActionsMenu
                target={toActionTarget(artifact)}
                actions={actions}
                sourceLink={getArtifactSourceLink(artifact)}
                placement="row"
                data-testid={`artifact-row-menu-${artifact.id}`}
              />
            )}
          </Box>
        </Box>
      </Box>
    </Sheet>
  );
}

/** The grid view: a card per artifact or live page, in the list's live-first order without group headers. */
export function ArtifactLibraryGrid({
  artifacts,
  actions,
}: {
  artifacts: ArtifactListItem[];
  actions: ArtifactActions;
}) {
  return (
    <Box component="ul" sx={gridSx} data-testid="artifact-library-grid">
      {artifacts.map(artifact => (
        <ArtifactCard key={`${artifact.rowKind}:${artifact.id}`} artifact={artifact} actions={actions} />
      ))}
    </Box>
  );
}

export function ArtifactLibraryGridSkeleton() {
  return (
    <Box component="ul" sx={gridSx} data-testid="artifact-library-loading">
      {Array.from({ length: 6 }, (_, index) => (
        <Sheet key={index} component="li" variant="outlined" sx={{ borderRadius: 'md', overflow: 'hidden' }}>
          <Skeleton variant="rectangular" sx={{ aspectRatio: '16 / 10', width: '100%', height: 'auto' }} />
          <Box sx={{ p: 1.25 }}>
            <Skeleton variant="text" level="title-sm" width="70%" />
            <Skeleton variant="text" level="body-xs" width="45%" />
          </Box>
        </Sheet>
      ))}
    </Box>
  );
}

export default ArtifactLibraryGrid;
