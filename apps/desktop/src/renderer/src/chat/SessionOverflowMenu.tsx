import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import ListDivider from '@mui/joy/ListDivider';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import { MoreIcon } from './icons';
import { SessionArtifactMenuItems } from './SessionArtifactMenuItems';
import type { SessionArtifact } from './sessionArtifacts';
import type { SessionCopyKind } from './useSessionCopy';

/**
 * The open session's "..." menu at the right end of the chat header. Holds the session-level
 * actions that are not worth a header button of their own; the sidebar row menu (SessionList)
 * carries the same Copy items for a session that is not open.
 */
export function SessionOverflowMenu({
  onCopy,
  artifactActions,
}: {
  onCopy: (kind: SessionCopyKind) => void;
  artifactActions?: {
    artifacts: readonly SessionArtifact[];
    onOpen: (entry: SessionArtifact) => void;
  };
}) {
  return (
    <Dropdown>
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
        data-testid="chat-header-menu"
      >
        <MenuItem onClick={() => onCopy('id')} data-testid="chat-header-copy-session-id-btn">
          Copy session ID
        </MenuItem>
        <MenuItem onClick={() => onCopy('debug')} data-testid="chat-header-copy-session-debug-btn">
          Copy debug info
        </MenuItem>
        {artifactActions && [
          <ListDivider key="artifacts-divider" />,
          <SessionArtifactMenuItems key="artifacts" {...artifactActions} />,
        ]}
      </Menu>
    </Dropdown>
  );
}
