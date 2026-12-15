import { useEffect, useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import ButtonGroup from '@mui/joy/ButtonGroup';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { formatLoopInterval, formatLoopUntil, type LoopState } from '@shared/loop';
import { hostClient } from '../host/HostClient';
import { hostChat } from '../host/hostChat';
import { useSessionHost } from '../host/sessionHost';
import { useSessionEvents } from '../host/useSessionEvents';
import { VISUALLY_HIDDEN } from '../visuallyHidden';
import { useSecondTick } from './backgroundTasks';
import { CloseIcon, LoopIcon, StopIcon } from './icons';
import { formatElapsed } from './statusLine';

/**
 * The session's loop on its host. Read when the session opens and again after a resync, and
 * followed from the host's pushes in between. A read that fails keeps what the pill already
 * shows: the next push or resync repairs it.
 */
export function useLoop(sessionId: string | null) {
  const [state, setState] = useState<LoopState | null>(null);
  // Bumped by a resync, which may have skipped a push: the loop is read again.
  const [reads, setReads] = useState(0);
  // A session's host can be learned after it first renders, so it is a dependency, not a constant.
  const hostId = useSessionHost(sessionId);

  useEffect(() => {
    setState(null);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    let live = true;
    let pushed = false;
    const unsubscribe = hostClient.onNotification('session/loopChanged', (event, from) => {
      if (from !== hostId || event.sessionId !== sessionId) return;
      pushed = true;
      setState(event.state);
    });
    hostChat
      .getLoop(sessionId)
      .then(value => {
        if (live && !pushed) setState(value);
      })
      .catch(error => console.warn('Could not read the loop', error));
    return () => {
      live = false;
      unsubscribe();
    };
  }, [sessionId, hostId, reads]);

  useSessionEvents(sessionId, { event: () => undefined, resync: () => setReads(count => count + 1) });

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

function useLoopStatusText(state: LoopState): string {
  const now = useSecondTick(state.nextRunAt !== null);
  // The tick idles while no run is scheduled, so its first value after a run is stale.
  return state.nextRunAt !== null
    ? `Next ${formatElapsed(state.nextRunAt - Math.max(now, Date.now()))}`
    : PHASE_LABEL[state.phase];
}

export function LoopHeaderControls({ state, onOpen }: { state: LoopState; onOpen(): void }) {
  const meta = useLoopStatusText(state);
  const ended = state.phase === 'ended';
  const stopLabel = ended ? 'Dismiss loop' : 'Stop loop';

  return (
    <>
      {/* Announce phase changes without reading out each countdown tick. */}
      <Box component="span" role="status" sx={VISUALLY_HIDDEN}>
        Loop {state.phase}
      </Box>
      <ButtonGroup
        size="sm"
        variant="soft"
        color={state.phase === 'paused' ? 'warning' : 'neutral'}
        role="group"
        aria-label="Loop controls"
        sx={{ flexShrink: 0 }}
        data-testid="loop-header-status"
      >
        <Button
          startDecorator={<LoopIcon size={14} />}
          aria-label={`Open loop details. ${meta}`}
          title="Open loop details"
          onClick={onOpen}
          sx={{ minHeight: 28, px: 1, fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
          data-testid="loop-header-open-btn"
        >
          {meta}
        </Button>
        <IconButton
          aria-label={stopLabel}
          title={stopLabel}
          onClick={() => void hostChat.loopCommand(state.sessionId, 'stop')}
          sx={{ '--IconButton-size': '28px' }}
          data-testid="loop-header-stop-btn"
        >
          {ended ? <CloseIcon /> : <StopIcon />}
        </IconButton>
      </ButtonGroup>
    </>
  );
}

export function LoopBar({ state }: { state: LoopState }) {
  const ended = state.phase === 'ended';
  const meta = useLoopStatusText(state);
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
          <LoopIcon size={14} />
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
          onClick={() => void hostChat.loopCommand(state.sessionId, 'stop')}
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
