import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import IconButton from '@mui/joy/IconButton';
import ListDivider from '@mui/joy/ListDivider';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Menu from '@mui/joy/Menu';
import MenuItem from '@mui/joy/MenuItem';
import {
  ArrowRightIcon,
  CloseIcon,
  ConversationIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GearIcon,
  GlobeIcon,
  LinkIcon,
  MoreIcon,
  PenIcon,
  RailTownIcon,
  TrashIcon,
  UsersIcon,
} from '../icons';
import { useMenuDismiss } from './useMenuDismiss';

export interface ArtifactMenuHandlers {
  /** Opens the artifact in the detail pane, as Enter on its row does. */
  open: () => void;
  openInChat: () => void;
  /** Absent while the Town is not offered. */
  showInTown?: () => void;
  copyLiveLink: () => void;
  openLivePage: () => void;
  /** Opens the publish form for an artifact that is not live, Share (Manage access) for one that is. */
  publishOrManage: () => void;
  /** The live page's settings, which Desktop edits on the web. Absent when there is no web app to open. */
  pageSettings?: () => void;
  rename: () => void;
  download: () => void;
  unpublish: () => void;
  delete: () => void;
}

/** The single-key shortcuts the menu shows; the focused row and the open menu both honour them. */
export function menuShortcut(
  key: string,
  live: boolean,
  handlers: Pick<ArtifactMenuHandlers, 'copyLiveLink' | 'rename'>
): (() => void) | null {
  const lower = key.toLowerCase();
  if (lower === 'c' && live) return handlers.copyLiveLink;
  if (lower === 'r') return handlers.rename;
  return null;
}

function Shortcut({ children }: { children: ReactNode }) {
  return (
    <Box
      component="kbd"
      sx={{ ml: 'auto', pl: 2, fontFamily: 'inherit', fontSize: 'xs', color: 'text.tertiary' }}
      aria-hidden="true"
    >
      {children}
    </Box>
  );
}

/**
 * The row and card `...` menu: Open, Copy link, Rename, Share, Page settings, then Delete in the
 * danger colour, with icons and the single-key shortcuts. Desktop keeps its own Open in chat,
 * Download and Unpublish alongside. Live-only items are left out (not greyed) for an artifact that
 * is not published, so the menu never offers what cannot happen.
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
  const menu = useRef<HTMLDivElement>(null);
  useMenuDismiss(open, onClose, anchor, menu);
  const item = (
    label: string,
    run: () => void,
    testId: string,
    decorator: ReactNode,
    options: { shortcut?: string; color?: 'danger' } = {}
  ) => (
    <MenuItem
      color={options.color}
      onClick={() => {
        onClose();
        run();
      }}
      data-testid={testId}
    >
      <ListItemDecorator>{decorator}</ListItemDecorator>
      {label}
      {options.shortcut && <Shortcut>{options.shortcut}</Shortcut>}
    </MenuItem>
  );
  const onMenuKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const run = menuShortcut(event.key, live, handlers);
    if (!run) return;
    event.preventDefault();
    onClose();
    run();
  };

  return (
    <>
      <IconButton
        ref={anchor}
        className="artifacts-place-card-more"
        size="sm"
        variant={inline ? 'plain' : 'soft'}
        color="neutral"
        aria-label={`More actions for ${title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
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
        ref={menu}
        anchorEl={anchor.current}
        onKeyDown={onMenuKeyDown}
        placement="bottom-end"
        size="sm"
        data-testid="artifacts-place-card-menu"
        sx={{ minWidth: 220, zIndex: 1300 }}
      >
        {item('Open', handlers.open, 'artifacts-place-menu-open', <ArrowRightIcon />, { shortcut: '\u21b5' })}
        {item('Open in chat', handlers.openInChat, 'artifacts-place-menu-open-in-chat', <ConversationIcon />)}
        {handlers.showInTown &&
          item('Show in Town', handlers.showInTown, 'artifacts-place-menu-show-in-town', <RailTownIcon />)}
        {live &&
          item('Copy link', handlers.copyLiveLink, 'artifacts-place-menu-copy-link', <LinkIcon />, { shortcut: 'C' })}
        {live && item('Open live page', handlers.openLivePage, 'artifacts-place-menu-open-live', <ExternalLinkIcon />)}
        <ListDivider />
        {item('Rename', handlers.rename, 'artifacts-place-menu-rename', <PenIcon />, { shortcut: 'R' })}
        {live
          ? item('Share\u2026', handlers.publishOrManage, 'artifacts-place-menu-share', <UsersIcon />)
          : item('Publish\u2026', handlers.publishOrManage, 'artifacts-place-menu-publish', <GlobeIcon />)}
        {live &&
          handlers.pageSettings &&
          item('Page settings\u2026', handlers.pageSettings, 'artifacts-place-menu-page-settings', <GearIcon />)}
        {item('Download', handlers.download, 'artifacts-place-menu-download', <DownloadIcon />)}
        <ListDivider />
        {live && item('Unpublish\u2026', handlers.unpublish, 'artifacts-place-menu-unpublish', <CloseIcon />)}
        {item('Delete', handlers.delete, 'artifacts-place-menu-delete', <TrashIcon />, { color: 'danger' })}
      </Menu>
    </>
  );
}
