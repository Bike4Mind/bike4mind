import Box from '@mui/joy/Box';
import ListDivider from '@mui/joy/ListDivider';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import MenuItem from '@mui/joy/MenuItem';
import type { MenuActions } from '@mui/joy/Menu';
import { useCallback, useRef, type KeyboardEvent as ReactKeyboardEvent, type SyntheticEvent } from 'react';
import {
  CHAT_SESSION_EXPORT_FORMAT_LABELS,
  CHAT_SESSION_EXPORT_FORMATS,
  type ChatSessionExportFormat,
} from '@shared/chat';
import { ArrowLeftIcon, ChevronIcon } from './icons';
import { keepMenuOpen } from './keepMenuOpen';
import { MenuShortcut } from './menuShortcuts';

/** The letter that runs each format's item; Word is the default, so it comes first. */
export const EXPORT_SHORTCUTS: Record<ChatSessionExportFormat, string> = {
  docx: 'W',
  html: 'H',
  md: 'M',
  txt: 'T',
  json: 'J',
};

/** The letters that open the Export view and copy Markdown; the same in the row menu and the header menu. */
export const EXPORT_VIEW_SHORTCUT = 'L';
export const COPY_MARKDOWN_SHORTCUT = 'K';

type KeyEvent = ReactKeyboardEvent<HTMLElement> & { defaultMuiPrevented?: boolean };

/**
 * Puts the menu's own highlight, and so focus, on Word each time the menu swaps to its Export view. After the
 * swap Joy's list drops its highlight and refocuses the first row, which is the back row, so focusing Word
 * directly loses to it however it is timed. `onItemsChange` runs in the same update as that reset, before
 * the user can have pressed a key, and Joy's own Home then ArrowDown actions land on the row after the back
 * row. Pass `actions` and `onItemsChange` to the `Menu` that renders SessionExportMenuItems.
 */
export function useExportViewFocus(view: 'main' | 'export') {
  const actions = useRef<MenuActions>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const onItemsChange = useCallback(() => {
    if (viewRef.current !== 'export') return;
    for (const key of ['Home', 'ArrowDown']) {
      // The list's key actions are the public way to move its highlight; the enum behind `type` is not exported.
      actions.current?.dispatch({
        type: 'list:keyDown',
        key,
        event: new KeyboardEvent('keydown', { key }),
      } as unknown as Parameters<MenuActions['dispatch']>[0]);
    }
  }, []);
  return { actions, onItemsChange };
}

/**
 * Left arrow or Escape on the back row goes back a view instead of closing the menu; marked handled so
 * Joy's own key handling stays out.
 */
export function onExportBackKeyDown(event: KeyEvent, onBack: (event: SyntheticEvent) => void) {
  if (event.key !== 'ArrowLeft' && event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  event.defaultMuiPrevented = true;
  onBack(event);
}

/**
 * The Export view of a session menu, shown in place of the main items (Joy has no nested menu) by both the
 * sidebar row menu and the chat header menu. Focus lands on Word, the format most people want; see useExportViewFocus.
 */
export function SessionExportMenuItems({
  onBack,
  onExport,
}: {
  onBack: (event: SyntheticEvent) => void;
  onExport: (format: ChatSessionExportFormat) => void;
}) {
  return (
    <>
      <MenuItem
        onClick={onBack}
        onKeyDown={event => onExportBackKeyDown(event, onBack)}
        data-testid="chat-export-back-btn"
      >
        <ListItemDecorator>
          <ArrowLeftIcon />
        </ListItemDecorator>
        Export
      </MenuItem>
      <ListDivider />
      {CHAT_SESSION_EXPORT_FORMATS.map(format => (
        <MenuItem
          key={format}
          onClick={() => onExport(format)}
          data-testid={`chat-export-${format}-btn`}
          data-shortcut={EXPORT_SHORTCUTS[format]}
          aria-keyshortcuts={EXPORT_SHORTCUTS[format]}
        >
          <Box sx={{ flex: 1 }}>{`${CHAT_SESSION_EXPORT_FORMAT_LABELS[format]} (.${format})`}</Box>
          <MenuShortcut letter={EXPORT_SHORTCUTS[format]} />
        </MenuItem>
      ))}
    </>
  );
}

/** The menu row that swaps a session menu to its Export view; Right arrow opens it too, as it does a submenu. */
export function SessionExportEntryItem({ onOpen, testId }: { onOpen: () => void; testId: string }) {
  return (
    <MenuItem
      onClick={event => {
        keepMenuOpen(event);
        onOpen();
      }}
      onKeyDown={event => {
        if (event.key !== 'ArrowRight') return;
        event.preventDefault();
        event.currentTarget.click();
      }}
      aria-haspopup="menu"
      data-testid={testId}
      data-shortcut={EXPORT_VIEW_SHORTCUT}
      aria-keyshortcuts={EXPORT_VIEW_SHORTCUT}
    >
      <Box sx={{ flex: 1 }}>Export</Box>
      <MenuShortcut letter={EXPORT_VIEW_SHORTCUT} />
      <ChevronIcon open={false} />
    </MenuItem>
  );
}

export function CopyMarkdownItem({ onCopy, testId }: { onCopy: () => void; testId: string }) {
  return (
    <MenuItem
      onClick={onCopy}
      data-testid={testId}
      data-shortcut={COPY_MARKDOWN_SHORTCUT}
      aria-keyshortcuts={COPY_MARKDOWN_SHORTCUT}
    >
      <Box sx={{ flex: 1 }}>Copy as Markdown</Box>
      <MenuShortcut letter={COPY_MARKDOWN_SHORTCUT} />
    </MenuItem>
  );
}
