import Box from '@mui/joy/Box';
import { bobStatusPillSx } from './bobStyles';

/** Marks a run Bob read signed in to the site, so its content is the user's own. */
export function BobSignedInBadge({ testId, label = 'Read signed in' }: { testId: string; label?: string }) {
  return (
    <Box
      component="span"
      title="Bob read this page signed in to your account. It stays on your account and is not shared."
      sx={{ ...bobStatusPillSx, display: 'inline-block', whiteSpace: 'nowrap', flex: 'none' }}
      data-testid={testId}
    >
      {label}
    </Box>
  );
}
