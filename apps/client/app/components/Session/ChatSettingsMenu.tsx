import React, { useEffect, useRef, useState } from 'react';
import { Box, IconButton, List, ListItem, ListItemButton, ListItemDecorator, Tooltip } from '@mui/joy';
import { useTheme } from '@mui/joy/styles';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import ContentCopyOutlinedIcon from '@mui/icons-material/ContentCopyOutlined';
import FormatSizeIcon from '@mui/icons-material/FormatSizeOutlined';
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined';
import WidthWideOutlinedIcon from '@mui/icons-material/WidthWideOutlined';
import SquareSlideToggle from '@client/app/components/SquareSlideToggle';
import { TextSizeStepper } from '@client/app/components/TextSize/TextSizeStepper';
import BottomSheet from '@client/app/components/common/BottomSheet';
import { useNotebookSearch } from '@client/app/contexts/NotebookSearchContext';
import { MENU_TOGGLE_H, MENU_TOGGLE_W, plusMenuListSx } from './menuListSx';
import { useCopySessionMarkdown } from './useCopySessionMarkdown';

type ChatSettingsMenuProps = {
  /** The phone top bar: a button sized like its menu button (Notebook Header) and a bottom sheet. */
  compact?: boolean;
  /** Chat width belongs to the desktop top bar (SessionTop); without these the row is left out. */
  fullWidth?: boolean;
  onFullWidthChange?: (value: boolean) => void;
};

const ROW_ICON_SX = { color: 'text.primary50', fontSize: '18px' } as const;

/**
 * The open chat's view settings behind one gear, in the desktop top bar (SessionTop) and the phone
 * top bar (Notebook Header): copy as Markdown, then switches with fixed labels, whose state is the
 * switch. Rows and switches match the composer's + menu (AttachFileButton, via menuListSx), and on a
 * phone it opens as a bottom sheet like that menu. A switch leaves the menu open so its new state can
 * be read back. Text size is the one app-wide setting here, the same account preference as in the
 * profile menu, so its label says so.
 */
const ChatSettingsMenu: React.FC<ChatSettingsMenuProps> = ({ compact = false, fullWidth, onFullWidthChange }) => {
  const theme = useTheme();
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const showPinnedOnly = useNotebookSearch(s => s.showPinnedOnly);
  const setShowPinnedOnly = useNotebookSearch(s => s.setShowPinnedOnly);
  const { copyMarkdown, copied } = useCopySessionMarkdown();

  useEffect(() => {
    if (copied) toast.success('Copied to clipboard');
  }, [copied]);

  // The bottom sheet closes itself; the desktop dropdown closes on a click outside or Escape.
  useEffect(() => {
    if (!open || compact) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, compact]);

  const switchRow = (
    label: string,
    icon: React.ReactNode,
    checked: boolean,
    onChange: (value: boolean) => void,
    testId: string
  ) => (
    <ListItem
      sx={{ p: 0 }}
      endAction={
        <SquareSlideToggle
          width={MENU_TOGGLE_W}
          height={MENU_TOGGLE_H}
          checked={checked}
          onChange={event => onChange(event.target.checked)}
          aria-label={label}
          data-testid={`${testId}-switch`}
        />
      }
    >
      <ListItemButton
        data-testid={`${testId}-btn`}
        onClick={() => onChange(!checked)}
        sx={{ color: 'text.primary', m: 0 }}
      >
        <ListItemDecorator>{icon}</ListItemDecorator>
        {label}
      </ListItemButton>
    </ListItem>
  );

  const menuList = (
    <List sx={plusMenuListSx(theme.palette.mode, compact)}>
      <ListItem sx={{ p: 0 }}>
        <ListItemButton
          data-testid="chat-settings-copy-markdown-btn"
          onClick={() => {
            setOpen(false);
            void copyMarkdown();
          }}
          sx={{ color: 'text.primary', m: 0 }}
        >
          <ListItemDecorator>
            <ContentCopyOutlinedIcon sx={ROW_ICON_SX} />
          </ListItemDecorator>
          Copy chat as Markdown
        </ListItemButton>
      </ListItem>
      {onFullWidthChange &&
        switchRow(
          'Expand chat width',
          <WidthWideOutlinedIcon sx={ROW_ICON_SX} />,
          !!fullWidth,
          onFullWidthChange,
          'chat-settings-full-width'
        )}
      {switchRow(
        'Show only pinned replies',
        <PushPinOutlinedIcon sx={ROW_ICON_SX} />,
        showPinnedOnly,
        setShowPinnedOnly,
        'chat-settings-pinned-only'
      )}
      {/* 9px matches a row button's 1px border and 8px padding, 4px where the switches end. */}
      <ListItem
        data-testid="chat-settings-text-size"
        sx={{ pl: '9px', pr: '4px', flexWrap: 'wrap', rowGap: 0.5, fontSize: '14px', color: 'text.primary' }}
      >
        <ListItemDecorator>
          <FormatSizeIcon sx={ROW_ICON_SX} />
        </ListItemDecorator>
        <Box sx={{ flex: '1 0 auto' }}>{t('textSize.appTitle', 'App text size')}</Box>
        {/* The phone sheet keeps the full-size buttons, to tap. */}
        <TextSizeStepper testId="chat-settings-text-size" dense={!compact} />
      </ListItem>
    </List>
  );

  // The filter is global and otherwise visible only inside the menu, so the gear says when it is on.
  const buttonLabel = showPinnedOnly ? 'Chat settings: showing only pinned replies' : 'Chat settings';

  return (
    <Box ref={rootRef} sx={{ position: 'relative', display: 'flex' }}>
      <Tooltip title={buttonLabel} disableInteractive>
        <IconButton
          ref={buttonRef}
          variant={showPinnedOnly ? 'soft' : 'outlined'}
          color={showPinnedOnly ? 'primary' : 'neutral'}
          size="sm"
          aria-label={buttonLabel}
          aria-haspopup="true"
          aria-expanded={open}
          data-testid="chat-settings-btn"
          onClick={() => setOpen(value => !value)}
          sx={compact ? undefined : { width: '32px', height: '32px', '--Icon-fontSize': '18px' }}
        >
          <SettingsOutlinedIcon />
        </IconButton>
      </Tooltip>
      {compact ? (
        <BottomSheet open={open} onClose={() => setOpen(false)} label="Chat settings" data-testid="chat-settings-sheet">
          {menuList}
        </BottomSheet>
      ) : (
        open && (
          <Box
            data-testid="chat-settings-menu"
            sx={{
              position: 'absolute',
              top: '100%',
              right: 0,
              mt: '8px',
              // Keeps the text size stepper clear of the longest label above it, Show only pinned replies.
              width: '320px',
              backgroundColor: 'background.surface',
              border: '1px solid',
              borderColor: 'divider',
              borderRadius: 'sm',
              boxShadow: 'md',
              zIndex: 1000,
              p: '8px',
            }}
          >
            {menuList}
          </Box>
        )
      )}
    </Box>
  );
};

export default ChatSettingsMenu;
