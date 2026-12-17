import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import ListDivider from '@mui/joy/ListDivider';
import ListItemDecorator from '@mui/joy/ListItemDecorator';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Typography from '@mui/joy/Typography';
import { keyframes } from '@mui/system';
import type { SidebarSection } from '@shared/sidebarSections';
import { CloseIcon, PlusIcon } from './icons';

export type SelectionBusy = 'archive' | 'move' | 'delete' | null;

// Sized to the mockup (28px, 8px inline padding, 13px) so the three actions fit one line at the
// default sidebar width; flexWrap only takes over when the sidebar is narrower than ~250px.
const actionSx = {
  minHeight: 28,
  px: '8px',
  fontSize: '13px',
  fontWeight: 600,
  borderRadius: '6px',
  whiteSpace: 'nowrap',
} as const;

const rise = keyframes({
  from: { opacity: 0, transform: 'translateY(8px)' },
  to: { opacity: 1, transform: 'translateY(0)' },
});

/** The batch actions for the sidebar's multi-selection; sits under the list so it never covers a row. */
export function SelectionBar({
  count,
  allSelected,
  allArchived,
  movable,
  busy,
  userSections,
  onSelectAll,
  onClear,
  onArchive,
  onMove,
  onNewSection,
  onDelete,
}: {
  count: number;
  /** Every drawn row is selected, so Select all has nothing to add. */
  allSelected: boolean;
  /** Every selected chat is archived, so the bar offers Unarchive. */
  allArchived: boolean;
  /** Selected chats a section can take: not pinned and not archived. */
  movable: number;
  busy: SelectionBusy;
  userSections: readonly SidebarSection[];
  onSelectAll: () => void;
  onClear: () => void;
  onArchive: () => void;
  onMove: (sectionId: string) => void;
  onNewSection: () => void;
  /** Absent leaves Delete out. */
  onDelete?: () => void;
}) {
  const disabled = busy !== null;
  return (
    <Box
      role="toolbar"
      aria-label="Selected chats"
      data-testid="sidebar-selection-bar"
      sx={{
        flexShrink: 0,
        pt: 1,
        px: 1.25,
        pb: 1.25,
        bgcolor: 'background.level1',
        borderTop: '1px solid',
        borderColor: 'divider',
        animation: `${rise} 120ms ease-out`,
        '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
        <Typography
          level="body-sm"
          aria-live="polite"
          sx={{ flex: 1, fontWeight: 600, color: 'text.primary' }}
          data-testid="sidebar-selection-count"
        >
          {count} selected
        </Typography>
        {!allSelected && (
          <Button
            size="sm"
            variant="plain"
            onClick={onSelectAll}
            disabled={disabled}
            sx={{ minHeight: 28, px: '6px', fontSize: '13px', fontWeight: 600 }}
            data-testid="sidebar-selection-select-all-btn"
          >
            Select all
          </Button>
        )}
        <IconButton
          size="sm"
          variant="plain"
          aria-label="Clear selection"
          sx={{ '--IconButton-size': '28px' }}
          onClick={onClear}
          disabled={disabled}
          data-testid="sidebar-selection-clear-btn"
        >
          <CloseIcon />
        </IconButton>
      </Box>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.75 }}>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          onClick={onArchive}
          loading={busy === 'archive'}
          disabled={disabled}
          sx={actionSx}
          data-testid="sidebar-selection-archive-btn"
        >
          {allArchived ? 'Unarchive' : 'Archive'}
        </Button>
        <Dropdown>
          <MenuButton
            size="sm"
            variant="outlined"
            color="neutral"
            loading={busy === 'move'}
            disabled={disabled || movable === 0}
            sx={actionSx}
            data-testid="sidebar-selection-move-btn"
          >
            Move to section
          </MenuButton>
          <Menu size="sm" placement="top-start" data-testid="sidebar-selection-move-menu">
            {userSections.map(section => (
              <MenuItem
                key={section.id}
                onClick={() => onMove(section.id)}
                data-testid="sidebar-selection-move-to-btn"
                data-section-id={section.id}
              >
                {section.name}
              </MenuItem>
            ))}
            {userSections.length > 0 && <ListDivider />}
            <MenuItem onClick={onNewSection} data-testid="sidebar-selection-new-section-btn">
              <ListItemDecorator>
                <PlusIcon />
              </ListItemDecorator>
              New section
            </MenuItem>
          </Menu>
        </Dropdown>
        {onDelete && (
          <Button
            size="sm"
            variant="outlined"
            color="danger"
            onClick={onDelete}
            loading={busy === 'delete'}
            disabled={disabled}
            sx={actionSx}
            data-testid="sidebar-selection-delete-btn"
          >
            Delete
          </Button>
        )}
      </Box>
    </Box>
  );
}
