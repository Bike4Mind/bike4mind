import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import ListDivider from '@mui/joy/ListDivider';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import { useState } from 'react';
import type { ChatSessionExportFormat } from '@shared/chat';
import { MoreIcon } from './icons';
import { keepMenuOpen } from './keepMenuOpen';
import { onMenuShortcutKeyDown } from './menuShortcuts';
import {
  CopyMarkdownItem,
  SessionExportEntryItem,
  SessionExportMenuItems,
  useExportViewFocus,
} from './SessionExportMenuItems';
import { SessionArtifactMenuItems } from './SessionArtifactMenuItems';
import type { SessionArtifact } from './sessionArtifacts';
import { ShowInTownItem } from './town/ShowInTownItem';
import type { SessionCopyKind } from './useSessionCopy';

/**
 * The open session's "..." menu at the right end of the chat header. Holds the session-level
 * actions that are not worth a header button of their own; the sidebar row menu (SessionList)
 * carries the same Export and Copy items for a session that is not open.
 */
export function SessionOverflowMenu({
  onCopy,
  onExport,
  onShowInTown,
  artifactActions,
}: {
  onCopy: (kind: SessionCopyKind) => void;
  /** Absent hides Export and Copy as Markdown, which only Desktop's own sessions can do. */
  onExport?: (format: ChatSessionExportFormat) => void;
  /** Absent for a session the Town does not show, or while the Town is not offered. */
  onShowInTown?: () => void;
  artifactActions?: {
    artifacts: readonly SessionArtifact[];
    onOpen: (entry: SessionArtifact) => void;
  };
}) {
  const [view, setView] = useState<'main' | 'export'>('main');
  const exportFocus = useExportViewFocus(view);
  return (
    <Dropdown
      onOpenChange={(_event, open) => {
        // Every opening starts on the main items, wherever the last one was left.
        if (!open) setView('main');
      }}
    >
      <MenuButton
        slots={{ root: IconButton }}
        slotProps={{
          root: {
            size: 'sm',
            variant: 'plain',
            color: 'neutral',
            'aria-label': 'Session options',
            'data-testid': 'chat-header-menu-btn',
          },
        }}
      >
        <MoreIcon />
      </MenuButton>
      <Menu
        size="sm"
        placement="bottom-end"
        sx={
          artifactActions
            ? { minWidth: 260, maxWidth: 340, maxHeight: 'min(420px, 70vh)', overflowY: 'auto' }
            : { minWidth: 180 }
        }
        actions={exportFocus.actions}
        onItemsChange={exportFocus.onItemsChange}
        onKeyDown={onMenuShortcutKeyDown}
        data-testid="chat-header-menu"
      >
        {view === 'export' && onExport ? (
          <SessionExportMenuItems
            onBack={event => {
              keepMenuOpen(event);
              setView('main');
            }}
            onExport={onExport}
          />
        ) : (
          [
            ...(onShowInTown
              ? [<ShowInTownItem key="show-in-town" onShow={onShowInTown} testId="chat-header-show-in-town-btn" />]
              : []),
            ...(onExport
              ? [
                  <SessionExportEntryItem
                    key="export"
                    onOpen={() => setView('export')}
                    testId="chat-header-export-btn"
                  />,
                  <ListDivider key="export-divider" />,
                  <CopyMarkdownItem
                    key="copy-markdown"
                    onCopy={() => onCopy('markdown')}
                    testId="chat-header-copy-session-markdown-btn"
                  />,
                ]
              : []),
            <MenuItem key="copy-id" onClick={() => onCopy('id')} data-testid="chat-header-copy-session-id-btn">
              Copy session ID
            </MenuItem>,
            <MenuItem key="copy-debug" onClick={() => onCopy('debug')} data-testid="chat-header-copy-session-debug-btn">
              Copy debug info
            </MenuItem>,
            ...(artifactActions
              ? [
                  <ListDivider key="artifacts-divider" />,
                  <SessionArtifactMenuItems key="artifacts" {...artifactActions} />,
                ]
              : []),
          ]
        )}
      </Menu>
    </Dropdown>
  );
}
