import { useRef } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Snackbar from '@mui/joy/Snackbar';
import type { TemporaryChatLeave } from './useTemporaryChatLeave';

/** Shown for this long; Joy pauses the timer while the toast is hovered or holds focus. */
export const TEMPORARY_CHAT_TOAST_MS = 4000;

export function TemporaryChatToast({ toast, close, undo }: TemporaryChatLeave) {
  // A new id remounts the Snackbar so a second toast gets its own full timer; the last id is kept while it closes.
  const shownId = useRef('');
  if (toast) shownId.current = toast.id;
  return (
    <Snackbar
      key={shownId.current}
      open={toast !== null}
      onClose={(_event, reason) => {
        if (reason !== 'clickaway') close();
      }}
      autoHideDuration={TEMPORARY_CHAT_TOAST_MS}
      variant="soft"
      color="neutral"
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      endDecorator={
        <Button
          size="sm"
          variant="plain"
          aria-label="Undo: restore temporary chat"
          onClick={undo}
          data-testid="temporary-chat-undo-btn"
        >
          Undo
        </Button>
      }
      data-testid="temporary-chat-toast"
    >
      <Box role="status" aria-live="polite">
        Temporary chat deleted.
      </Box>
    </Snackbar>
  );
}
