import { FC, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Button, Dropdown, IconButton, Menu, MenuButton, Tooltip, Typography } from '@mui/joy';
import Close from '@mui/icons-material/Close';
import InfoOutlined from '@mui/icons-material/InfoOutlined';
import AttachFileOutlined from '@mui/icons-material/AttachFileOutlined';
import KeyboardArrowDown from '@mui/icons-material/KeyboardArrowDown';
import FilesSection from '@client/app/components/Session/AISettings/FilesSection';
import { useAdvancedAISettings } from '@client/app/components/Session/AdvancedAISettings';
import { HEADER_ICON_BUTTON_SX } from '@client/app/components/Session/AISettings/headerIconButtonSx';
import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { statusPillSx, useStatusLineCompact } from './ComposerStatusLine';

interface NotebookFilesChipProps {
  totalFilesCount: number;
  /** Some files were embedded with a model this deployment no longer searches with. */
  hasEmbeddingMismatches: boolean;
  model: string;
  isMobile: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
}

const DESCRIPTION = 'Sent to the AI with every message in this chat. They stay until you remove them.';

/**
 * The notebook's files on the composer's status line (ComposerStatusLine), where the toolbar used
 * to carry a files button. Desktop opens the files panel as a menu; phones open the existing
 * Session Files modal (SessionBottomModals). Renders nothing while the notebook has no files.
 */
const NotebookFilesChip: FC<NotebookFilesChipProps> = ({
  totalFilesCount,
  hasEmbeddingMismatches,
  model,
  isMobile,
  open,
  setOpen,
}) => {
  const { t } = useTranslation();
  const menuRef = useRef<HTMLDivElement>(null);
  const setSessionFilesOpen = useAdvancedAISettings(s => s.setSessionFilesOpen);
  const compact = useStatusLineCompact();

  if (totalFilesCount <= 0) return null;

  // The paperclip says "attached"; that they go with every message, unlike a one-off attachment,
  // is in the tooltip and the panel's title.
  const label = `${totalFilesCount} ${totalFilesCount === 1 ? 'file' : 'files'}`;
  const tooltip = hasEmbeddingMismatches
    ? 'Some files were indexed for a different model, so search cannot reach them. Open to reprocess.'
    : 'Files in this chat, sent with every message';
  // Out of room on the status line: the icon and the number, the words in the tooltip and the name.
  const shown = compact ? String(totalFilesCount) : label;
  const title = compact ? `${label}. ${tooltip}` : tooltip;
  const color = hasEmbeddingMismatches ? 'danger' : 'neutral';
  const sx = statusPillSx(hasEmbeddingMismatches ? 'var(--joy-palette-danger-plainColor)' : undefined);
  const icon = <AttachFileOutlined sx={{ fontSize: 14, color: 'inherit', transform: 'rotate(45deg)' }} />;

  if (isMobile) {
    return (
      <Button
        size="sm"
        variant="plain"
        color={color}
        data-testid="session-files-btn"
        startDecorator={icon}
        onClick={() => setSessionFilesOpen(true)}
        aria-label={compact ? label : undefined}
        sx={sx}
      >
        {shown}
      </Button>
    );
  }

  return (
    <Dropdown
      open={open}
      onOpenChange={(_, isOpen) => {
        setOpen(isOpen);
        if (isOpen) setTimeout(() => menuRef.current?.focus(), 100);
      }}
    >
      <Tooltip title={title} placement="top" variant="soft">
        <MenuButton
          slots={{ root: Button }}
          slotProps={{
            root: {
              size: 'sm',
              variant: 'plain',
              color,
              startDecorator: icon,
              // The arrow says it opens; dropped with the words when the line runs out of room.
              endDecorator: compact ? undefined : (
                <KeyboardArrowDown
                  sx={{
                    fontSize: 14,
                    color: 'inherit',
                    mx: '-3px',
                    // Points up at the panel while it is open.
                    transform: open ? 'rotate(180deg)' : 'none',
                    transition: 'transform 0.2s ease',
                  }}
                />
              ),
            },
          }}
          data-testid="session-files-btn"
          aria-label={compact ? label : undefined}
          sx={sx}
        >
          {shown}
        </MenuButton>
      </Tooltip>
      {/* Framed like the Tools dropdown (ToolsButton + the sticky header in ToolsSection). */}
      <Menu
        ref={menuRef}
        placement="top-start"
        // 8px clear of the chip.
        modifiers={[{ name: 'offset', options: { offset: [0, 8] } }]}
        autoFocus
        sx={{
          zIndex: 1400,
          width: '400px',
          maxHeight: '400px',
          overflow: 'auto',
          p: '8px',
          backgroundColor: 'background.body',
          border: theme => `1px solid ${theme.vars.palette.neutral.outlinedBorder}`,
          boxShadow: 'none',
          ...scrollbarStyles,
        }}
      >
        {/* The -8px margins break out of the menu's padding so the bottom border runs edge to edge. */}
        <Box
          data-testid="notebook-files-header"
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 1,
            p: '8px 12px',
            mx: '-8px',
            mt: '-8px',
            mb: '12px',
            borderBottom: '1px solid',
            borderColor: 'border.soft',
            position: 'sticky',
            top: '-8px',
            backgroundColor: 'background.body',
            zIndex: 10,
          }}
        >
          <Typography sx={{ color: 'text.primary', fontSize: '14px' }}>Files in this chat</Typography>
          {/* Help + close pair styled like the Tools dropdown header (HEADER_ICON_BUTTON_SX). */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Tooltip title={DESCRIPTION} placement="top" sx={{ maxWidth: '260px' }}>
              <IconButton
                variant="plain"
                size="sm"
                aria-label="About files in this chat"
                data-testid="notebook-files-info-btn"
                sx={HEADER_ICON_BUTTON_SX}
              >
                <InfoOutlined sx={{ fontSize: '16px' }} />
              </IconButton>
            </Tooltip>
            <IconButton
              variant="plain"
              size="sm"
              aria-label={t('a11y.close_files', 'Close files')}
              onClick={() => setOpen(false)}
              data-testid="close-files-dropdown"
              sx={HEADER_ICON_BUTTON_SX}
            >
              <Close sx={{ fontSize: '16px' }} />
            </IconButton>
          </Box>
        </Box>
        <FilesSection model={model} />
      </Menu>
    </Dropdown>
  );
};

export default NotebookFilesChip;
