import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';

/** What brings the compaction's row into sight: scrolling the thread to it, or showing the thread at all. */
export type CompactPillAction = 'jump' | 'show';

/**
 * Floats above the composer while an automatic compaction runs and its row in the thread is not
 * on screen. Zero height, so it never moves the composer or the thread.
 */
export function CompactPill({ action, onClick }: { action: CompactPillAction; onClick: () => void }) {
  return (
    <Box sx={{ position: 'relative', height: 0 }}>
      <Box sx={{ position: 'absolute', bottom: 8, left: 0, right: 0, display: 'flex', justifyContent: 'center' }}>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          onClick={onClick}
          startDecorator={<CircularProgress size="sm" thickness={2} sx={{ '--CircularProgress-size': '14px' }} />}
          // Opaque in both modes: it floats over the thread's text.
          sx={{
            borderRadius: 'xl',
            boxShadow: 'sm',
            zIndex: 1,
            fontWeight: 'md',
            bgcolor: 'background.surface',
            '&:hover': { bgcolor: 'background.level1' },
          }}
          data-testid="chat-compact-pill"
          data-action={action}
        >
          {`Compacting... \u00b7 ${action === 'jump' ? 'Jump to latest' : 'Show chat'}`}
        </Button>
      </Box>
    </Box>
  );
}
