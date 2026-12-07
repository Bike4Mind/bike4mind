import { useRef } from 'react';
import Box from '@mui/joy/Box';
import CircularProgress from '@mui/joy/CircularProgress';
import IconButton from '@mui/joy/IconButton';
import Menu from '@mui/joy/Menu';
import Tooltip from '@mui/joy/Tooltip';
import { updateNoticeVersion } from '@shared/update';
import { DownloadIcon } from '../chat/icons';
import { RailTooltipTitle } from '../chat/rail/PlaceRail';
import { UpdateRestartConfirm } from '../chat/UpdateSettings';
import type { AppUpdateController } from '../chat/useAppUpdate';

function labelFor(controller: AppUpdateController, version: string): string {
  const { state, downloadFailed } = controller;
  if (state.status === 'downloading') return `Downloading Bike4Mind ${version}, ${state.percent}%`;
  if (state.status === 'ready') return `Restart to update to Bike4Mind ${version}`;
  if (downloadFailed) return `The download did not finish. Try again to update to Bike4Mind ${version}`;
  return `Update to Bike4Mind ${version}`;
}

/**
 * The pending update as a round button above the avatar at the rail's foot. The rail never
 * collapses, so this stays reachable with the sidebar hidden. Dismissing and release notes
 * stay in Settings.
 */
export function UpdateRailButton({ controller }: { controller: AppUpdateController }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const { state, downloadFailed, blockedBy } = controller;
  // A failed download outranks an earlier dismissal: the user has just asked for this version.
  const version =
    updateNoticeVersion(state) ?? (downloadFailed ? updateNoticeVersion({ ...state, dismissedVersion: null }) : null);
  if (!version) return null;

  const downloading = state.status === 'downloading';
  const ready = state.status === 'ready';
  const failed = downloadFailed && !downloading && !ready;
  const label = labelFor(controller, version);
  const onClick = downloading ? undefined : ready ? () => void controller.install(false) : () => controller.download();

  return (
    <>
      <Tooltip
        title={<RailTooltipTitle label={label} />}
        placement="right"
        size="sm"
        variant="outlined"
        enterDelay={400}
      >
        <IconButton
          ref={anchor}
          variant="solid"
          color={failed ? 'danger' : 'primary'}
          aria-label={label}
          aria-disabled={downloading || undefined}
          data-testid="sidebar-update-btn"
          data-state={failed ? 'failed' : state.status}
          onClick={onClick}
          sx={{
            '--IconButton-size': '28px',
            borderRadius: '50%',
            cursor: downloading ? 'progress' : 'pointer',
          }}
        >
          {downloading ? (
            <CircularProgress
              determinate
              value={state.percent}
              size="sm"
              thickness={2}
              color="neutral"
              sx={{ '--CircularProgress-size': '26px', '--CircularProgress-trackColor': 'transparent' }}
              aria-valuenow={state.percent}
            >
              <DownloadIcon />
            </CircularProgress>
          ) : (
            <DownloadIcon />
          )}
        </IconButton>
      </Tooltip>
      <Menu
        open={!!blockedBy && ready}
        anchorEl={anchor.current}
        onClose={controller.dismissBlock}
        placement="right-end"
        size="sm"
        sx={{ maxWidth: 300, p: 1.5 }}
        data-testid="sidebar-update-confirm"
      >
        {blockedBy && (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            <UpdateRestartConfirm
              busy={blockedBy}
              onKeep={controller.dismissBlock}
              onRestart={() => void controller.install(true)}
            />
          </Box>
        )}
      </Menu>
    </>
  );
}
