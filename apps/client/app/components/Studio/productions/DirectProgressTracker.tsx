import type { ReactNode } from 'react';
import { CircularProgress, Stack, Typography } from '@mui/joy';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import ErrorOutlineRoundedIcon from '@mui/icons-material/ErrorOutlineRounded';
import RadioButtonUncheckedRoundedIcon from '@mui/icons-material/RadioButtonUncheckedRounded';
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

const ICON_SX = { fontSize: 16 } as const;

const STEP_ICON: Record<DirectStepState, ReactNode> = {
  pending: <RadioButtonUncheckedRoundedIcon sx={{ ...ICON_SX, color: 'text.tertiary' }} />,
  running: <CircularProgress size="sm" sx={{ '--CircularProgress-size': '14px' }} />,
  done: <CheckCircleRoundedIcon color="success" sx={ICON_SX} />,
  failed: <ErrorOutlineRoundedIcon color="error" sx={ICON_SX} />,
};

const stepLabel = (key: DirectStepKey, progress: DirectProgress) =>
  key === 'shots' && progress.shots.total > 0
    ? `Shots ${progress.shots.done}/${progress.shots.total}`
    : STEP_LABEL[key];

/** Direct's steps as a short checklist, each with its state, and the error of any step that failed. */
const DirectProgressTracker = ({ progress }: { progress: DirectProgress }) => (
  <Stack
    component="ol"
    spacing={0.5}
    aria-label="Direct steps"
    data-testid="production-direct-progress"
    sx={{ m: 0, px: 2, py: 1, listStyle: 'none', flexShrink: 0, borderBottom: '1px solid', borderColor: 'divider' }}
  >
    {DIRECT_STEP_KEYS.map(key => {
      const { state, error } = progress.steps[key];
      return (
        <Stack key={key} component="li" spacing={0.25} data-testid={`production-direct-step-${key}`} data-state={state}>
          <Typography
            level="body-sm"
            startDecorator={STEP_ICON[state]}
            textColor={state === 'pending' ? 'text.tertiary' : 'text.primary'}
          >
            {stepLabel(key, progress)}
          </Typography>
          {state === 'failed' && (
            <Typography
              level="body-xs"
              color="danger"
              sx={{ pl: 3 }}
              data-testid={`production-direct-step-${key}-error`}
            >
              {error}
            </Typography>
          )}
        </Stack>
      );
    })}
  </Stack>
);

export default DirectProgressTracker;
