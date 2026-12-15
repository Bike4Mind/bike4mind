import { useRef, type ReactNode } from 'react';
import IconButton from '@mui/joy/IconButton';
import ListDivider from '@mui/joy/ListDivider';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Menu from '@mui/joy/Menu';
import MenuItem from '@mui/joy/MenuItem';
import { CopyIcon, DownloadIcon, ExternalLinkIcon, MoreIcon, PenIcon, TrashIcon } from '../icons';

export interface ArtifactMenuHandlers {
  openInChat: () => void;
  copyLiveLink: () => void;
  openLivePage: () => void;
  /** Opens the publish form for an artifact that is not live, Manage access for one that is. */
  publishOrManage: () => void;
  rename: () => void;
  download: () => void;
  unpublish: () => void;
  delete: () => void;
}

/**
 * The card's menu, in the web library's order. Live-only items are left out (not greyed) for an
 * artifact that is not published, so the menu never offers what cannot happen.
 */
export function ArtifactCardMenu({
  open,
  onOpenChange,
  title,
  selected,
  live,
  handlers,
  inline = false,
  buttonSx,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** The selected card keeps its button showing; the rest show it on hover and on focus. */
  selected: boolean;
  live: boolean;
  handlers: ArtifactMenuHandlers;
  /** In a table row's actions cell, in flow; otherwise pinned to a grid card's corner. */
  inline?: boolean;
  /** Overrides the button's placement on a card. */
  buttonSx?: Record<string, unknown>;
}) {
  const onClose = () => onOpenChange(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const item = (label: string, run: () => void, testId: string, decorator?: ReactNode, color?: 'danger') => (
    <MenuItem
      color={color}
      onClick={() => {
        onClose();
        run();
      }}
      data-testid={testId}
    >
      {decorator && <ListItemDecorator>{decorator}</ListItemDecorator>}
      {label}
    </MenuItem>
  );

  return (
    <>
      <IconButton
        ref={anchor}
        className="artifacts-place-card-more"
        size="sm"
        variant="soft"
        color="neutral"
        aria-label={`More actions for ${title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        // Focus stays on the button while the menu is open, so its Escape is handled here.
        onKeyDown={event => event.key === 'Escape' && open && onClose()}
        data-testid="artifacts-place-card-menu-btn"
        sx={{
          ...(inline ? {} : { position: 'absolute', top: 6, right: 6 }),
          // Hidden until hover, keyboard focus or selection; kept in the tab order the whole time.
          opacity: selected || open ? 1 : 0,
          '&:focus-visible': { opacity: 1 },
          ...buttonSx,
        }}
      >
        <MoreIcon />
      </IconButton>
      <Menu
        open={open}
        anchorEl={anchor.current}
        onClose={onClose}
        placement="bottom-end"
        size="sm"
        data-testid="artifacts-place-card-menu"
        sx={{ minWidth: 190, zIndex: 1300 }}
      >
        {item('Open in chat', handlers.openInChat, 'artifacts-place-menu-open-in-chat')}
        {live && item('Copy live link', handlers.copyLiveLink, 'artifacts-place-menu-copy-link', <CopyIcon />)}
        {live && item('Open live page', handlers.openLivePage, 'artifacts-place-menu-open-live', <ExternalLinkIcon />)}
        {item(
          live ? 'Manage access...' : 'Publish...',
          handlers.publishOrManage,
          live ? 'artifacts-place-menu-manage-access' : 'artifacts-place-menu-publish'
        )}
        <ListDivider />
        {item('Rename...', handlers.rename, 'artifacts-place-menu-rename', <PenIcon />)}
        {item('Download', handlers.download, 'artifacts-place-menu-download', <DownloadIcon />)}
        <ListDivider />
        {live && item('Unpublish...', handlers.unpublish, 'artifacts-place-menu-unpublish')}
        {item('Delete...', handlers.delete, 'artifacts-place-menu-delete', <TrashIcon />, 'danger')}
      </Menu>
    </>
  );
}
