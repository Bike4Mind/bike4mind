import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import LinearProgress from '@mui/joy/LinearProgress';
import Link from '@mui/joy/Link';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { updateNoticeVersion, type UpdateState } from '@shared/update';
import { ReportThisButton } from '../feedback/ReportThisButton';
import { CloseIcon } from './icons';
import { UpdateRestartConfirm } from './UpdateSettings';
import type { AppUpdateController } from './useAppUpdate';

/** What the card can do beyond informing. Without it the card only informs. */
export type UpdateNoticeActions = Pick<
  AppUpdateController,
  'blockedBy' | 'downloadFailed' | 'download' | 'install' | 'dismissBlock'
>;

export interface UpdateNoticeProps {
  state: UpdateState;
  onOpenRelease: (url: string) => void;
  onDismiss: (version: string) => void;
  actions?: UpdateNoticeActions;
  contained?: boolean;
}

const EDGE = 12;

function noticeTitle(state: UpdateState, inApp: boolean): string {
  if (inApp && state.status === 'downloading') return 'Downloading update';
  if (inApp && state.status === 'ready') return 'Ready to install';
  return 'Update available';
}

/**
 * The version the notice shows, or null when it shows nothing. Shared with AppNotices, which holds
 * the What's new card back while this notice is up.
 */
export function shownNoticeVersion(state: UpdateState, downloadFailed: boolean): string | null {
  // A failed download outranks an earlier dismissal: the user has just asked for this version.
  return (
    updateNoticeVersion(state) ?? (downloadFailed ? updateNoticeVersion({ ...state, dismissedVersion: null }) : null)
  );
}

/**
 * Given `actions` the card downloads and installs; which version it shows, if any,
 * is updateNoticeVersion's call.
 */
export function UpdateNotice({ state, onOpenRelease, onDismiss, actions, contained = false }: UpdateNoticeProps) {
  const version = shownNoticeVersion(state, actions?.downloadFailed ?? false);
  if (!version) return null;
  const releaseUrl = state.releaseUrl;
  const offer = !actions || state.status === 'available';

  return (
    <Sheet
      variant="outlined"
      role="status"
      data-testid="update-notice"
      sx={{
        position: contained ? 'absolute' : 'fixed',
        bottom: EDGE,
        right: EDGE,
        // Keep session panel controls above the notice when the thread is short.
        zIndex: contained ? 1 : 'snackbar',
        width: `min(280px, calc(100% - ${2 * EDGE}px))`,
        p: 1.5,
        borderRadius: 'md',
        boxShadow: 'md',
      }}
    >
      {/* useFlexGap throughout: a margin-spaced Stack resets its children's own margins. */}
      <Stack spacing={1.25} useFlexGap>
        <Stack spacing={0.25} useFlexGap>
          <Stack direction="row" spacing={1} useFlexGap alignItems="center">
            <Typography level="title-sm" sx={{ flex: 1, minWidth: 0 }} data-testid="update-notice-title">
              {noticeTitle(state, !!actions)}
            </Typography>
            {offer && (
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                onClick={() => onDismiss(version)}
                aria-label={`Dismiss the notice for Bike4Mind ${version}`}
                // Puts the glyph, not the 2rem hit area, on the card's padding line and the title's.
                sx={{ m: -1 }}
                data-testid="update-notice-dismiss-btn"
              >
                <CloseIcon />
              </IconButton>
            )}
          </Stack>
          <Typography level="body-xs" sx={{ overflowWrap: 'anywhere' }} data-testid="update-notice-version-text">
            Bike4Mind {version}
          </Typography>
          {offer && releaseUrl && (
            <Link
              level="body-xs"
              component="button"
              onClick={() => onOpenRelease(releaseUrl)}
              sx={{ alignSelf: 'flex-start' }}
              data-testid="update-notice-release-link"
            >
              {actions ? 'Release notes' : 'Release notes and download'}
            </Link>
          )}
        </Stack>

        {actions && <NoticeActions state={state} actions={actions} />}
      </Stack>
    </Sheet>
  );
}

const DOWNLOAD_FAILED = 'The download did not finish.';

function NoticeActions({ state, actions }: { state: UpdateState; actions: UpdateNoticeActions }) {
  if (state.status === 'downloading') {
    return (
      <Stack direction="row" spacing={1} useFlexGap alignItems="center">
        <LinearProgress
          determinate
          value={state.percent}
          size="sm"
          sx={{ flex: 1 }}
          aria-label="Update download progress"
          data-testid="update-notice-progress"
        />
        {/* Kept out of the live region, which would read out every percent; the bar carries it. */}
        <Typography level="body-xs" aria-hidden data-testid="update-notice-percent-text">
          {state.percent}%
        </Typography>
      </Stack>
    );
  }

  if (state.status === 'ready') {
    if (actions.blockedBy) {
      return (
        <Stack spacing={1} useFlexGap>
          <UpdateRestartConfirm
            busy={actions.blockedBy}
            onKeep={actions.dismissBlock}
            onRestart={() => void actions.install(true)}
          />
        </Stack>
      );
    }
    return (
      <Button
        size="sm"
        onClick={() => void actions.install(false)}
        sx={{ alignSelf: 'flex-end' }}
        data-testid="update-notice-install-btn"
      >
        Restart to update
      </Button>
    );
  }

  return (
    <>
      {actions.downloadFailed && (
        <Stack direction="row" spacing={1} useFlexGap alignItems="center" justifyContent="space-between">
          <Typography level="body-xs" color="danger" data-testid="update-notice-error-text">
            {DOWNLOAD_FAILED}
          </Typography>
          <ReportThisButton message={DOWNLOAD_FAILED} source="update" />
        </Stack>
      )}
      <Button
        size="sm"
        onClick={actions.download}
        sx={{ alignSelf: 'flex-end' }}
        data-testid="update-notice-download-btn"
      >
        {actions.downloadFailed ? 'Try again' : 'Update'}
      </Button>
    </>
  );
}

/** The notice wired to main through `controller`, which the account label shares. */
export function AppUpdateNotice({ controller, contained }: { controller: AppUpdateController; contained?: boolean }) {
  return (
    <UpdateNotice
      state={controller.state}
      actions={controller}
      contained={contained}
      onOpenRelease={url => void window.b4m.shell.openExternal(url)}
      onDismiss={controller.dismiss}
    />
  );
}
