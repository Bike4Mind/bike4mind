import React, { useEffect, useRef, useState } from 'react';
import { Box, IconButton, List, ListItem, ListItemButton, ListItemDecorator, Tooltip } from '@mui/joy';
import { useTheme } from '@mui/joy/styles';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import ContentCopyOutlinedIcon from '@mui/icons-material/ContentCopyOutlined';
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined';
import WidthWideOutlinedIcon from '@mui/icons-material/WidthWideOutlined';
import SquareSlideToggle from '@client/app/components/SquareSlideToggle';
import { MENU_TOGGLE_H, MENU_TOGGLE_W, plusMenuListSx } from './menuListSx';

type ChatSettingsMenuProps = {
  onCopyMarkdown: () => void;
  showPinnedOnly: boolean;
  onShowPinnedOnlyChange: (value: boolean) => void;
  fullWidth: boolean;
  onFullWidthChange: (value: boolean) => void;
};

const ROW_ICON_SX = { color: 'text.primary50', fontSize: '18px' } as const;

/**
 * The open chat's view settings behind one gear in the top bar (SessionTop): copy as Markdown, then two
 * switches with fixed labels, whose state is the switch. Rows and switches match the composer's + menu
 * (AttachFileButton, via menuListSx). A switch leaves the menu open so its new state can be read back.
 */
const ChatSettingsMenu: React.FC<ChatSettingsMenuProps> = ({
  onCopyMarkdown,
  showPinnedOnly,
  onShowPinnedOnlyChange,
  fullWidth,
  onFullWidthChange,
}) => {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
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
  }, [open]);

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

  return (
    <Box ref={rootRef} sx={{ position: 'relative', display: 'flex' }}>
      <Tooltip title="Chat settings" disableInteractive>
        <IconButton
          ref={buttonRef}
          variant="outlined"
          color="neutral"
          size="sm"
          aria-label="Chat settings"
          aria-haspopup="true"
          aria-expanded={open}
          data-testid="chat-settings-btn"
          onClick={() => setOpen(value => !value)}
          sx={{ width: '32px', height: '32px', '--Icon-fontSize': '18px' }}
        >
          <SettingsOutlinedIcon />
        </IconButton>
      </Tooltip>
      {open && (
        <Box
          data-testid="chat-settings-menu"
          sx={{
            position: 'absolute',
            top: '100%',
            right: 0,
            mt: '8px',
            // Fits the longest label, Show only pinned replies, on one line beside its switch.
            width: '300px',
            backgroundColor: 'background.surface',
            border: '1px solid',
            borderColor: 'divider',
            borderRadius: 'sm',
            boxShadow: 'md',
            zIndex: 1000,
            p: '8px',
          }}
        >
          <List sx={plusMenuListSx(theme.palette.mode, false)}>
            <ListItem sx={{ p: 0 }}>
              <ListItemButton
                data-testid="chat-settings-copy-markdown-btn"
                onClick={() => {
                  setOpen(false);
                  onCopyMarkdown();
                }}
                sx={{ color: 'text.primary', m: 0 }}
              >
                <ListItemDecorator>
                  <ContentCopyOutlinedIcon sx={ROW_ICON_SX} />
                </ListItemDecorator>
                Copy chat as Markdown
              </ListItemButton>
            </ListItem>
            {switchRow(
              'Expand chat width',
              <WidthWideOutlinedIcon sx={ROW_ICON_SX} />,
              fullWidth,
              onFullWidthChange,
              'chat-settings-full-width'
            )}
            {switchRow(
              'Show only pinned replies',
              <PushPinOutlinedIcon sx={ROW_ICON_SX} />,
              showPinnedOnly,
              onShowPinnedOnlyChange,
              'chat-settings-pinned-only'
            )}
          </List>
        </Box>
      )}
    </Box>
  );
};

export default ChatSettingsMenu;
