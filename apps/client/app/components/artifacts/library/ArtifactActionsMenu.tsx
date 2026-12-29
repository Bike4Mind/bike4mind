import React from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import {
  Dropdown,
  IconButton,
  ListDivider,
  ListItemDecorator,
  Menu,
  MenuButton,
  MenuItem,
  Tooltip,
  Typography,
} from '@mui/joy';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import LinkIcon from '@mui/icons-material/Link';
import PublishIcon from '@mui/icons-material/Publish';
import DriveFileRenameOutlineIcon from '@mui/icons-material/DriveFileRenameOutline';
import DownloadIcon from '@mui/icons-material/Download';
import GroupsOutlinedIcon from '@mui/icons-material/GroupsOutlined';
import DeleteIcon from '@mui/icons-material/Delete';
import ArticleOutlinedIcon from '@mui/icons-material/ArticleOutlined';
import LinkOffIcon from '@mui/icons-material/LinkOff';
import PublicIcon from '@mui/icons-material/Public';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import { getArtifactFileExtension } from './artifactLibraryFormat';
import { MenuShortcut, useMenuShortcuts } from './menuShortcut';
import { displayTitle, type ArtifactActions, type ArtifactActionTarget } from './useArtifactActions';

export type ArtifactActionsMenuProps = {
  target: ArtifactActionTarget;
  actions: ArtifactActions;
  /** The notebook or project to open, or null when the source is missing or the artifact is standalone. */
  sourceLink: { kind: 'notebook' | 'project'; to: string } | null;
  /** The list adds Open, Copy link, Share and the publish items; the detail page has its own buttons for those. */
  placement: 'row' | 'detail';
  'data-testid'?: string;
};

/** The "More actions" menu for one artifact, shared by the list rows, the grid cards and the detail header. */
export function ArtifactActionsMenu({
  target,
  actions,
  sourceLink,
  placement,
  'data-testid': testId,
}: ArtifactActionsMenuProps) {
  const isLive = target.live !== null;
  const isRow = placement === 'row';
  const title = displayTitle(target.title);
  const canShareType = target.type === 'html';
  const detailPath = `/artifacts/${target.id}`;
  const menu = useMenuShortcuts({
    c: isRow && isLive ? () => void actions.copyLiveLink(target) : undefined,
    r: () => actions.requestRename(target),
  });

  return (
    <Dropdown open={menu.open} onOpenChange={menu.onOpenChange}>
      <Tooltip title="More actions" size="sm">
        <MenuButton
          slots={{ root: IconButton }}
          slotProps={{
            root: {
              size: 'sm',
              variant: placement === 'detail' ? 'outlined' : 'plain',
              color: 'neutral',
              'aria-label': `More actions for ${title}`,
              'data-testid': testId,
              // A row is one big link; the menu must not also open the artifact.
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
        {/* Joy's Menu passes props to its direct children, so these are listed one by one, not in a Fragment. */}
        {isRow && (
          <MenuItem component={RouterLink} to={detailPath}>
            <ListItemDecorator>
              <ArticleOutlinedIcon />
            </ListItemDecorator>
            Open
            <MenuShortcut>{'\u21b5'}</MenuShortcut>
          </MenuItem>
        )}
        {isRow && isLive && (
          <MenuItem onClick={() => void actions.copyLiveLink(target)}>
            <ListItemDecorator>
              <LinkIcon />
            </ListItemDecorator>
            Copy link
            <MenuShortcut>C</MenuShortcut>
          </MenuItem>
        )}
        <MenuItem onClick={() => actions.requestRename(target)}>
          <ListItemDecorator>
            <DriveFileRenameOutlineIcon />
          </ListItemDecorator>
          Rename
          <MenuShortcut>R</MenuShortcut>
        </MenuItem>
        {isRow && isLive && (
          <MenuItem onClick={() => actions.manageAccess(target)}>
            <ListItemDecorator>
              <PublicIcon />
            </ListItemDecorator>
            Share...
          </MenuItem>
        )}
        {isRow && isLive && (
          <MenuItem onClick={() => actions.pageSettings(target)} data-testid="artifact-row-menu-page-settings">
            <ListItemDecorator>
              <TuneRoundedIcon />
            </ListItemDecorator>
            Page settings...
          </MenuItem>
        )}
        {isRow && !isLive && (
          <MenuItem onClick={() => void actions.publish(target)}>
            <ListItemDecorator>
              <PublishIcon />
            </ListItemDecorator>
            Publish...
          </MenuItem>
        )}
        {actions.canShareWithOrganization && (
          <MenuItem
            disabled={!canShareType}
            onClick={() => actions.requestShareWithOrganization(target)}
            data-testid="artifact-menu-share-with-organization"
          >
            <ListItemDecorator>
              <GroupsOutlinedIcon />
            </ListItemDecorator>
            {canShareType ? (
              'Share with organization'
            ) : (
              <Tooltip title="Only HTML artifacts can be shared for now." size="sm">
                {/* A disabled item takes no pointer events, so the tooltip needs them back. */}
                <span style={{ pointerEvents: 'auto' }}>Share with organization</span>
              </Tooltip>
            )}
          </MenuItem>
        )}
        <ListDivider />
        {isRow && (
          <MenuItem component="a" href={detailPath} target="_blank" rel="noopener noreferrer">
            <ListItemDecorator>
              <OpenInNewIcon />
            </ListItemDecorator>
            Open in new tab
          </MenuItem>
        )}
        <MenuItem onClick={() => void actions.download(target)}>
          <ListItemDecorator>
            <DownloadIcon />
          </ListItemDecorator>
          Download
          <Typography level="body-xs" textColor="text.tertiary" sx={{ ml: 'auto', pl: 2 }}>
            .{getArtifactFileExtension(target.type)}
          </Typography>
        </MenuItem>
        {sourceLink && (
          <MenuItem component={RouterLink} to={sourceLink.to}>
            <ListItemDecorator>
              <OpenInNewIcon />
            </ListItemDecorator>
            Open source {sourceLink.kind}
          </MenuItem>
        )}
        {isLive && (
          <MenuItem onClick={() => actions.requestUnpublish(target)}>
            <ListItemDecorator>
              <LinkOffIcon />
            </ListItemDecorator>
            Unpublish
          </MenuItem>
        )}
        <ListDivider />
        <MenuItem color="danger" onClick={() => actions.requestDelete(target)}>
          <ListItemDecorator sx={{ color: 'inherit' }}>
            <DeleteIcon />
          </ListItemDecorator>
          Delete...
        </MenuItem>
      </Menu>
    </Dropdown>
  );
}

export default ArtifactActionsMenu;
