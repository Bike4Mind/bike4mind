import { Chip, CircularProgress, Stack, Typography } from '@mui/joy';
import {
  DIRECT_STEP_KEYS,
  type DirectProgress,
  type DirectStepKey,
  type DirectStepState,
} from './useDirectRunProgress';

const STEP_LABEL: Record<DirectStepKey, string> = {
  storyboard: 'Storyboard',
  shots: 'Shots',
  audio: 'Audio',
  assemble: 'Assembled',
};

const STEP_COLOR: Record<DirectStepState, 'neutral' | 'primary' | 'success' | 'danger'> = {
  pending: 'neutral',
  running: 'primary',
  done: 'success',
  failed: 'danger',
};

const stepLabel = (key: DirectStepKey, progress: DirectProgress) =>
  key === 'shots' && progress.shots.total > 0
    ? `Shots ${progress.shots.done}/${progress.shots.total}`
    : STEP_LABEL[key];

/** Direct's steps in order with each one's state, and the error of any step that failed. */
const DirectProgressTracker = ({ progress }: { progress: DirectProgress }) => (
  <Stack
    spacing={0.75}
    data-testid="production-direct-progress"
    sx={{ px: 2, py: 1, flexShrink: 0, borderBottom: '1px solid', borderColor: 'divider' }}
  >
    <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap>
      {DIRECT_STEP_KEYS.map(key => {
        const { state } = progress.steps[key];
        return (
          <Chip
            key={key}
            size="sm"
            variant={state === 'pending' ? 'outlined' : 'soft'}
            color={STEP_COLOR[state]}
            startDecorator={
              state === 'running' ? (
                <CircularProgress size="sm" sx={{ '--CircularProgress-size': '12px' }} />
              ) : undefined
            }
            data-testid={`production-direct-step-${key}`}
            data-state={state}
          >
            {stepLabel(key, progress)}
          </Chip>
        );
      })}
    </Stack>
    {DIRECT_STEP_KEYS.filter(key => progress.steps[key].state === 'failed').map(key => (
      <Typography key={key} level="body-xs" color="danger" data-testid={`production-direct-step-${key}-error`}>
        {STEP_LABEL[key]}: {progress.steps[key].error}
      </Typography>
    ))}
  </Stack>
);

export default DirectProgressTracker;
