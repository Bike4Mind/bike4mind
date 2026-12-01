import { useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { formatLoopInterval, formatLoopUntil, type LoopState } from '@shared/loop';
import { useSecondTick } from './backgroundTasks';
import { ClockIcon, CloseIcon, StopIcon } from './icons';
import { formatElapsed } from './statusLine';

export function useLoop(sessionId: string | null) {
  const [state, setState] = useState<LoopState | null>(null);
  useEffect(() => {
    setState(null);
    if (!sessionId || !window.b4m.chat.getLoop) return;
    let live = true;
    let pushed = false;
    const unsubscribe = window.b4m.chat.onLoopChanged(event => {
      if (event.sessionId !== sessionId) return;
      pushed = true;
      setState(event.state);
    });
    void window.b4m.chat
      .getLoop(sessionId)
      .then(value => {
        if (live && !pushed) setState(value);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      unsubscribe();
    };
  }, [sessionId]);
  return state?.sessionId === sessionId ? state : null;
}

const PHASE_LABEL: Record<LoopState['phase'], string> = {
  scheduled: 'Scheduled',
  waiting: 'Waiting',
  running: 'Running',
  paused: 'Paused',
  ended: 'Ended',
};

/** "Every 5m after completion, until 6:00 PM": the detail the row keeps in its tooltip. */
export function loopCadence(state: LoopState): string {
  const cadence =
    state.intervalMs === null ? 'Model-paced' : `Every ${formatLoopInterval(state.intervalMs)} after completion`;
  return state.until === undefined ? cadence : `${cadence}, until ${formatLoopUntil(state.until)}`;
}

export function LoopBar({ state }: { state: LoopState }) {
  const ended = state.phase === 'ended';
  const now = useSecondTick(state.nextRunAt !== null);
  // The tick idles while no run is scheduled, so its first value after a run is stale.
  const meta =
    state.nextRunAt !== null
      ? `Next ${formatElapsed(state.nextRunAt - Math.max(now, Date.now()))}`
      : PHASE_LABEL[state.phase];
  const message = state.error ?? state.notice;
  const cadence = loopCadence(state);

  return (
    <Box role="status" sx={{ minWidth: 0 }} data-testid="loop-status">
      <Stack direction="row" alignItems="center" spacing={0.75} sx={{ minHeight: 26, minWidth: 0 }}>
        <Box
          sx={{
            display: 'flex',
            flexShrink: 0,
            color: state.phase === 'paused' ? 'warning.plainColor' : 'text.tertiary',
          }}
          title={cadence}
        >
          <ClockIcon size={14} />
        </Box>
        <Typography
          level="body-xs"
          noWrap
          sx={{ flex: 1, minWidth: 0 }}
          title={`${state.prompt}\n${cadence}`}
          data-testid="loop-status-prompt"
        >
          {state.prompt}
        </Typography>
        <Typography
          level="body-xs"
          textColor={state.phase === 'paused' ? 'warning.plainColor' : 'text.tertiary'}
          noWrap
          sx={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}
          title={cadence}
          aria-live={state.nextRunAt !== null ? 'off' : undefined}
          data-testid="loop-status-meta"
        >
          {meta}
        </Typography>
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label={ended ? 'Dismiss loop' : 'Stop loop'}
          title={ended ? 'Dismiss' : 'Stop loop'}
          onClick={() => void window.b4m.chat.loopCommand(state.sessionId, 'stop')}
          sx={{ '--IconButton-size': '24px' }}
          data-testid="loop-stop-btn"
        >
          {ended ? <CloseIcon /> : <StopIcon />}
        </IconButton>
      </Stack>
      {message && (
        <Typography
          level="body-xs"
          textColor={state.error ? 'danger.plainColor' : 'text.tertiary'}
          noWrap
          title={message}
          sx={{ pl: 2.75, minWidth: 0 }}
          data-testid="loop-status-message"
        >
          {message}
        </Typography>
      )}
    </Box>
  );
}
