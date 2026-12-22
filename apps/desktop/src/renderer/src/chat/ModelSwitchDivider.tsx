import Box from '@mui/joy/Box';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { ModelSwitch } from './modelSources';

/**
 * Where a conversation moved to another model (see modelSwitches). Drawn across the column, like
 * the clear/compact boundary, because it is not a turn: it marks which model answers from here on.
 */
export function ModelSwitchDivider({ change }: { change: ModelSwitch }) {
  return (
    <Stack
      direction="row"
      spacing={1}
      alignItems="center"
      role="separator"
      aria-label={change.label}
      data-testid="chat-model-switch"
    >
      <Box sx={{ flex: 1, borderTop: '1px solid', borderColor: 'divider' }} />
      <Stack direction="row" spacing={0.5} alignItems="center" sx={{ minWidth: 0, color: 'text.tertiary' }}>
        <Box component="span" aria-hidden sx={{ display: 'flex', flexShrink: 0 }}>
          {change.icon}
        </Box>
        <Typography level="body-xs" textColor="text.tertiary" noWrap>
          {change.label}
        </Typography>
      </Stack>
      <Box sx={{ flex: 1, borderTop: '1px solid', borderColor: 'divider' }} />
    </Stack>
  );
}
