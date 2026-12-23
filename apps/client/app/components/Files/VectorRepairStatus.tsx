import { Box, Button, CircularProgress, Tooltip, Typography } from '@mui/joy';
import Schedule from '@mui/icons-material/Schedule';
import WarningIcon from '@mui/icons-material/Warning';
import type { IFabFileDocument } from '@bike4mind/common';
import { useRetryVectorize } from '@client/app/hooks/data/useRetryVectorize';
import { red } from '@client/app/utils/themes/colors';
import { getVectorRepairText, type VectorRepairState } from '@client/app/utils/vectorRepairState';

const ICON_SIZE = 16;

function StateIcon({ state }: { state: VectorRepairState }) {
  if (state === 'repairing') return <CircularProgress size="sm" sx={{ '--CircularProgress-size': '1rem' }} />;
  if (state === 'retrying') return <Schedule sx={{ fontSize: ICON_SIZE, color: 'text.tertiary' }} />;
  return <WarningIcon sx={{ fontSize: ICON_SIZE, color: red[400] }} />;
}

interface VectorRepairProps {
  fileId: string;
  state: VectorRepairState;
  isSharedToMe: boolean;
}

/** Icon-only form, with the status text as its tooltip. */
export function VectorRepairIcon({ fileId, state, isSharedToMe }: VectorRepairProps) {
  const text = getVectorRepairText(state, isSharedToMe);
  return (
    <Tooltip title={text} size="sm">
      <Box
        role="img"
        aria-label={text}
        data-testid={`vector-repair-icon-${fileId}`}
        // The grid card turns pointer events off around its marks, which would leave the tooltip unreachable.
        sx={{ display: 'flex', alignItems: 'center', flexShrink: 0, pointerEvents: 'auto' }}
      >
        <StateIcon state={state} />
      </Box>
    </Tooltip>
  );
}

/** Status line with its Retry button. A file still being retried automatically offers Retry in its menu only. */
export function VectorRepairStatus({
  file,
  state,
  isSharedToMe,
}: {
  file: IFabFileDocument;
  state: VectorRepairState;
  isSharedToMe: boolean;
}) {
  const retry = useRetryVectorize(file.id);
  const showRetry = !isSharedToMe && state !== 'retrying';

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: { xs: 'column', md: 'row' },
        alignItems: { xs: 'stretch', md: 'center' },
        justifyContent: 'space-between',
        gap: 1,
        width: '100%',
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
        <StateIcon state={state} />
        <Typography level="body-xs" role="status" sx={{ color: 'fileBrowser.lightTextColor' }}>
          {getVectorRepairText(state, isSharedToMe)}
        </Typography>
      </Box>
      {showRetry && (
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          data-testid={`vector-repair-retry-btn-${file.id}`}
          aria-label={`Retry making ${file.fileName} searchable`}
          disabled={state === 'repairing' || retry.isPending}
          onClick={e => {
            e.stopPropagation();
            retry.mutate(file.id);
          }}
        >
          Retry
        </Button>
      )}
    </Box>
  );
}
