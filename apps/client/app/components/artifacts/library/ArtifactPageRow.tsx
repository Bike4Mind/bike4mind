import React from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import {
  Box,
  Dropdown,
  IconButton,
  Link,
  ListDivider,
  ListItemDecorator,
  Menu,
  MenuButton,
  MenuItem,
  Tooltip,
} from '@mui/joy';
import type { ArtifactListPageRow } from '@bike4mind/common';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import LinkIcon from '@mui/icons-material/Link';
import PublicIcon from '@mui/icons-material/Public';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import FileDownloadOutlinedIcon from '@mui/icons-material/FileDownloadOutlined';
import LinkOffIcon from '@mui/icons-material/LinkOff';
import { ArtifactThumbnail } from '@client/app/components/common/ArtifactThumbnail';
import { MenuShortcut, useMenuShortcuts } from './menuShortcut';
import { absoluteLiveUrl, displayTitle, type ArtifactActions, type ArtifactActionTarget } from './useArtifactActions';

/**
 * The pieces of a page row: a live page with no artifact row of its own (a published reply, a
 * published file, or a page whose artifact was deleted or never existed). There is no detail page,
 * so the title opens the live page and the menu acts on that one page.
 */

/** Enough for the shared copy/open actions, which only read the live link. */
export function pageActionTarget(row: ArtifactListPageRow): ArtifactActionTarget {
  return {
    id: row.id,
    title: row.title,
    type: row.type as ArtifactActionTarget['type'],
    versionCount: row.page.versionsCount ?? 1,
    live: { url: row.live.url, viewCount: row.live.viewCount, liveCount: 1 },
  };
}

/** The reply's notebook, when it still exists and the caller can open it. */
export function getPageSourceLink(row: ArtifactListPageRow): string | null {
  const sessionId = row.page.source.sessionId;
  if (row.page.source.kind !== 'reply' || !sessionId) return null;
  if (row.sourceExists !== true || row.sourceName === null) return null;
  return `/notebooks/${sessionId}`;
}

/** The line under a page row's title. */
export function PageSourceLine({ row }: { row: ArtifactListPageRow }) {
  if (row.page.source.kind === 'fabfile') return <>Published file</>;
  if (row.page.source.kind === 'bundle') {
    return <>{row.orphanReason === 'uploadedDirectly' ? 'Uploaded directly' : 'Live page of a deleted artifact'}</>;
  }
  const notebookLink = getPageSourceLink(row);
  if (!notebookLink) return <>Reply in a notebook</>;
  return (
    <>
      Reply in{' '}
      <Link
        component={RouterLink}
        to={notebookLink}
        onClick={(event: React.MouseEvent) => event.stopPropagation()}
        color="neutral"
        underline="hover"
        // Inline, not Joy's inline-flex, so a long name is cut by the line's ellipsis instead of vanishing.
        sx={{ display: 'inline', fontWeight: 500, color: 'inherit', textDecorationColor: 'currentColor' }}
        data-testid="artifact-source-link"
      >
        {row.sourceName || 'Untitled notebook'}
      </Link>{' '}
      notebook
    </>
  );
}

/** A reply or file gets its glyph; an orphaned bundle keeps its screenshot when it has one. */
export function PageThumbnail({
  row,
  size,
  glyphSize,
}: {
  row: ArtifactListPageRow;
  size: number | 'fill';
  /** The glyph's size in px; defaults to 40 when filling, else 60% of `size`. */
  glyphSize?: number;
}) {
  const kind = row.page.source.kind;
  if (kind === 'bundle') {
    return (
      <ArtifactThumbnail
        publicId={row.page.publicId}
        title={row.title}
        thumbnailUrl={row.page.thumbnailUrl}
        size={size}
        letterSize={glyphSize}
      />
    );
  }
  const Glyph = kind === 'reply' ? ChatBubbleOutlineIcon : InsertDriveFileOutlinedIcon;
  const fill = size === 'fill';
  return (
    <Box
      aria-hidden
      data-testid={`artifact-page-glyph-${kind}`}
      sx={{
        width: fill ? '100%' : size,
        height: fill ? '100%' : size,
        flex: 'none',
        display: 'grid',
        placeItems: 'center',
        borderRadius: fill ? 0 : 'sm',
        bgcolor: 'background.level2',
        color: 'text.tertiary',
      }}
    >
      <Glyph sx={{ fontSize: glyphSize ?? (fill ? 40 : Math.round(Number(size) * 0.6)) }} />
    </Box>
  );
}

export type ArtifactPageActionsMenuProps = {
  row: ArtifactListPageRow;
  actions: ArtifactActions;
  'data-testid'?: string;
};

/**
 * The page row's "More actions" menu. Rename, Download and Delete never show: there is no artifact
 * to act on. Export opens Page settings, where the export buttons live.
 */
export function ArtifactPageActionsMenu({ row, actions, 'data-testid': testId }: ArtifactPageActionsMenuProps) {
  const target = pageActionTarget(row);
  const notebookLink = getPageSourceLink(row);
  const menu = useMenuShortcuts({ c: () => void actions.copyLiveLink(target) });
  return (
    <Dropdown open={menu.open} onOpenChange={menu.onOpenChange}>
      <Tooltip title="More actions" size="sm">
        <MenuButton
          slots={{ root: IconButton }}
          slotProps={{
            root: {
              size: 'sm',
              variant: 'plain',
              color: 'neutral',
              'aria-label': `More actions for ${displayTitle(row.title)}`,
              'data-testid': testId,
              onClick: (event: React.MouseEvent) => event.stopPropagation(),
            } as Record<string, unknown>,
          }}
        >
          <MoreHorizIcon />
        </MenuButton>
      </Tooltip>
      <Menu
        placement="bottom-end"
        size="sm"
        sx={{ minWidth: 230, zIndex: 'var(--joy-zIndex-modal)' }}
        onClick={(event: React.MouseEvent) => event.stopPropagation()}
        onKeyDown={menu.onKeyDown}
        data-testid={testId ? `${testId}-list` : undefined}
      >
        <MenuItem onClick={() => actions.openLivePage(target)}>
          <ListItemDecorator>
            <OpenInNewIcon />
          </ListItemDecorator>
          Open
          <MenuShortcut>{'\u21b5'}</MenuShortcut>
        </MenuItem>
        <MenuItem onClick={() => void actions.copyLiveLink(target)}>
          <ListItemDecorator>
            <LinkIcon />
          </ListItemDecorator>
          Copy link
          <MenuShortcut>C</MenuShortcut>
        </MenuItem>
        <MenuItem onClick={() => actions.managePageAccess(row.page)} data-testid="artifact-row-menu-manage-access">
          <ListItemDecorator>
            <PublicIcon />
          </ListItemDecorator>
          Share...
        </MenuItem>
        <MenuItem onClick={() => actions.openPageSettings(row.page)} data-testid="artifact-row-menu-page-settings">
          <ListItemDecorator>
            <TuneRoundedIcon />
          </ListItemDecorator>
          Page settings...
        </MenuItem>
        <ListDivider />
        {notebookLink && (
          <MenuItem component={RouterLink} to={notebookLink}>
            <ListItemDecorator>
              <OpenInNewIcon />
            </ListItemDecorator>
            Open source notebook
          </MenuItem>
        )}
        <MenuItem onClick={() => actions.openPageSettings(row.page)} data-testid="artifact-row-menu-export">
          <ListItemDecorator>
            <FileDownloadOutlinedIcon />
          </ListItemDecorator>
          Export...
        </MenuItem>
        <ListDivider />
        <MenuItem onClick={() => actions.requestUnpublishPage(row.page)} data-testid="artifact-row-menu-unpublish">
          <ListItemDecorator>
            <LinkOffIcon />
          </ListItemDecorator>
          Unpublish
        </MenuItem>
      </Menu>
    </Dropdown>
  );
}

/** The live page's absolute URL, for the title link. */
export const pageLiveHref = (row: ArtifactListPageRow) => absoluteLiveUrl(row.live.url);
