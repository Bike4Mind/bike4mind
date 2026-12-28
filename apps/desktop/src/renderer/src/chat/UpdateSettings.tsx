import Alert from '@mui/joy/Alert';
import Button from '@mui/joy/Button';
import Divider from '@mui/joy/Divider';
import LinearProgress from '@mui/joy/LinearProgress';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { describeBusy, type UpdateBusyReport } from '@shared/update';
import { useEffect } from 'react';
import { CopyMessageButton } from './CopyMessageButton';
import { takeUpdateCheckRequest, UpdateCheckStatus, useCheckRun, useUpdateCheckRequest } from './UpdateCheckStatus';
import type { AppUpdateController } from './useAppUpdate';
import { WhatsNewSection } from './WhatsNewSection';

/**
 * The version, and whatever can be done about it.
 *
 * The About page of Settings rather than a window of its own. It was a dialog because
 * downloading megabytes and restarting the app are not things to put one click from a list -
 * a page keeps that, because the actions still sit under the version, the last check and,
 * when there is one, the warning naming what a restart would end. Nothing has moved closer to
 * a stray click; the window around it was all that went.
 *
 * A failed check is said plainly here, with a retry, but never raised as a chip or a notice:
 * the user did not ask about a feed they cannot reach (see updateAttention).
 */
export function UpdateSettings({ controller }: { controller: AppUpdateController }) {
  const { state, initialization, blockedBy, check, download, install, dismissBlock } = controller;
  const { run, start } = useCheckRun(state, check);
  const scanning = run.phase === 'scanning';
  const checkRequested = useUpdateCheckRequest(request => request.pending);
  // Main skips a check once an update is downloading or staged.
  const canCheck = state.status !== 'unsupported' && state.status !== 'ready' && !blockedBy;
  const downloading = state.status === 'downloading';

  useEffect(() => {
    if (initialization?.status === 'loading' || !checkRequested || !takeUpdateCheckRequest()) return;
    if (initialization?.status === 'failed') {
      initialization.retry();
      return;
    }
    if (canCheck && !downloading) start();
  }, [initialization, checkRequested, canCheck, downloading, start]);

  if (initialization) {
    return (
      <Stack spacing={1} sx={{ alignItems: 'flex-start' }}>
        <Typography level="body-sm" data-testid="update-body" role="status">
          {initialization.status === 'loading' ? 'Loading update status...' : "Couldn't load update status."}
        </Typography>
        {initialization.status === 'failed' && (
          <Button size="sm" variant="outlined" onClick={initialization.retry} data-testid="update-retry-status-btn">
            Reload update status
          </Button>
        )}
      </Stack>
    );
  }

  const body = (() => {
    switch (state.status) {
      case 'unsupported':
        // Honest about why rather than silent: a dev run and a fork both land here, and a row
        // that simply never finds an update is more confusing than one that says it will not look.
        return <Typography level="body-sm">This build does not check for updates.</Typography>;
      case 'checking':
        return <Typography level="body-sm">Checking for updates...</Typography>;
      case 'available':
        return <Typography level="body-sm">Version {state.version} is available.</Typography>;
      case 'downloading':
        return (
          <Stack spacing={1}>
            <Typography level="body-sm">Downloading version {state.version}...</Typography>
            <LinearProgress determinate value={state.percent} />
          </Stack>
        );
      case 'ready':
        return (
          <Typography level="body-sm">
            Version {state.version} is downloaded. It runs after the app restarts.
          </Typography>
        );
      case 'up-to-date':
        return <Typography level="body-sm">This is the newest version.</Typography>;
      case 'unreachable':
        return <Typography level="body-sm">Couldn't reach the update server.</Typography>;
      default:
        return <Typography level="body-sm">No update has been found yet.</Typography>;
    }
  })();

  const releaseUrl = state.releaseUrl;

  return (
    <Stack spacing={1.5} data-testid="update-settings">
      {/* The summary line drops the version once an update is pending, and a bug report wants the
          exact string, so it is always here to read or copy. */}
      <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
        <Typography level="body-sm" textColor="text.tertiary">
          Version
        </Typography>
        <Typography
          level="body-sm"
          fontFamily="monospace"
          sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
          data-testid="update-current-version"
        >
          {state.currentVersion}
        </Typography>
        <CopyMessageButton
          text={state.currentVersion}
          label="Copy version"
          testId="settings-about-copy-version-btn"
          alwaysVisible
        />
      </Stack>
      {state.status !== 'unsupported' && <UpdateCheckStatus run={run} checkedAt={state.checkedAt} />}

      <div data-testid="update-body">{body}</div>

      {blockedBy && (
        <UpdateRestartConfirm busy={blockedBy} onKeep={dismissBlock} onRestart={() => void install(true)} />
      )}

      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ justifyContent: 'flex-end' }}>
        {canCheck && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            disabled={scanning || downloading}
            onClick={start}
            data-testid="update-check-btn"
          >
            {scanning ? 'Checking...' : state.status === 'unreachable' ? 'Try again' : 'Check again'}
          </Button>
        )}

        {state.status === 'available' && (
          <Button size="sm" variant="solid" disabled={scanning} onClick={download} data-testid="update-download-btn">
            Download and update
          </Button>
        )}

        {state.status === 'ready' && !blockedBy && (
          <Button size="sm" variant="solid" onClick={() => void install(false)} data-testid="update-install-btn">
            Restart and install
          </Button>
        )}
      </Stack>

      <Divider />
      <WhatsNewSection currentVersion={state.currentVersion} releaseUrl={releaseUrl} />
    </Stack>
  );
}

/** What a restart would end, and the choice to go ahead anyway. Also used by the update notice. */
export function UpdateRestartConfirm({
  busy,
  onKeep,
  onRestart,
}: {
  busy: UpdateBusyReport;
  onKeep: () => void;
  onRestart: () => void;
}) {
  return (
    <>
      <Alert color="warning" variant="soft" data-testid="update-busy-alert">
        <Stack spacing={0.5}>
          <Typography level="body-sm" sx={{ fontWeight: 'md' }}>
            {describeBusy(busy)}
          </Typography>
          <Typography level="body-xs">
            Restarting stops all of it. Anything a session has not finished writing is lost.
          </Typography>
        </Stack>
      </Alert>
      {/* Wraps in the narrow update notice instead of overflowing it. */}
      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ justifyContent: 'flex-end' }}>
        <Button size="sm" variant="outlined" color="neutral" onClick={onKeep} data-testid="update-keep-btn">
          Keep working
        </Button>
        {/* The user has now been told exactly what this ends, so it says so. */}
        <Button size="sm" variant="solid" color="danger" onClick={onRestart} data-testid="update-force-install-btn">
          Restart anyway
        </Button>
      </Stack>
    </>
  );
}
