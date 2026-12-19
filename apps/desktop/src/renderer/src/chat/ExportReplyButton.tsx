import Box from '@mui/joy/Box';
import IconButton from '@mui/joy/IconButton';
import { COPY_BUTTON_CLASS } from './CopyMessageButton';
import { DownloadIcon } from './icons';

const LABEL = 'Export reply';

/**
 * Saves one reply to a file. The outcome is the useSessionCopy toast the caller owns, so the
 * button keeps no state; native `title` for the reason CopyMessageButton gives.
 */
export function ExportReplyButton({ onExport }: { onExport: () => void }) {
  return (
    <Box component="span" sx={{ display: 'inline-flex' }}>
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label={LABEL}
        title={LABEL}
        onClick={onExport}
        className={COPY_BUTTON_CLASS}
        data-state="idle"
        data-testid="chat-message-assistant-export-btn"
        sx={{ '--IconButton-size': '1.5rem' }}
      >
        <DownloadIcon />
      </IconButton>
    </Box>
  );
}
