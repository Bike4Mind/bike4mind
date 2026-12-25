import Box from '@mui/joy/Box';
import MenuItem from '@mui/joy/MenuItem';
import { MenuShortcut } from '../menuShortcuts';

/** Goes to where a session stands in the Town. Shared by the sidebar row menu and the chat header menu. */
export function ShowInTownItem({ onShow, testId }: { onShow: () => void; testId: string }) {
  return (
    <MenuItem onClick={onShow} data-testid={testId} data-shortcut="T" aria-keyshortcuts="T">
      <Box sx={{ flex: 1 }}>Show in Town</Box>
      <MenuShortcut letter="T" />
    </MenuItem>
  );
}
