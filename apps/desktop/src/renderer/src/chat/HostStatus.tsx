import Box from '@mui/joy/Box';
import IconButton from '@mui/joy/IconButton';
import LinearProgress from '@mui/joy/LinearProgress';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { HostEntry, HostInstallFailure, HostInstallProgress } from '@shared/hostConnection';
import type { HostConnectFailure } from '@shared/hostProtocol';
import { sshRouteCommand, type SshHostRoute } from '@shared/sshTarget';
import {
  failureMessage,
  failureNextStep,
  failureTitle,
  type HostTone,
  UNINSTALL_FAILED_TITLE,
} from '../host/hostPresentation';
import { OPERATION_LABEL, type HostOperation } from '../host/hostOperations';
import { CopyMessageButton } from './CopyMessageButton';
import { CloseIcon } from './icons';

const DOT_COLOR: Record<HostTone, string> = {
  success: 'success.solidBg',
  warning: 'warning.solidBg',
  danger: 'danger.solidBg',
  primary: 'primary.solidBg',
  neutral: 'neutral.400',
};

/** A host's state as a coloured dot; the words travel as its accessible name. */
export function HostStatusDot({ tone, label, testId }: { tone: HostTone; label: string; testId: string }) {
  return (
    <Box
      role="img"
      aria-label={label}
      data-testid={testId}
      data-tone={tone}
      sx={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, bgcolor: DOT_COLOR[tone] }}
    />
  );
}

/**
 * What went wrong, in the host's own words, the one step that fixes it when Desktop recognises
 * the failure, and the command that reproduces it. The text is rendered as text (never as
 * markup): it comes from a remote machine.
 */
export function HostErrorDetail({
  failure,
  hostKind = 'remote',
  route,
  testId,
  title,
  color = 'danger',
}: {
  failure: HostConnectFailure | HostInstallFailure;
  hostKind?: HostEntry['kind'];
  /** `warning` for a failure Desktop is still retrying past, `danger` for one that stopped it. */
  color?: 'danger' | 'warning';
  /** Replaces failureTitle's, for a failure whose kind alone does not say what was attempted. */
  title?: string;
  /** How the machine is reached; its ssh command is offered to reproduce the failure. */
  route: SshHostRoute | null;
  testId: string;
}) {
  // A download failure happened on this computer, so an ssh command would reproduce nothing.
  const command = route && failure.kind !== 'runtimeDownloadFailed' ? sshRouteCommand(route) : null;
  const nextStep = failureNextStep(failure, hostKind);
  return (
    <Sheet variant="soft" color={color} sx={{ borderRadius: 'sm', p: 1.25 }} data-testid={testId}>
      <Typography level="title-sm" data-testid={`${testId}-title`}>
        {title ?? failureTitle(failure, hostKind)}
      </Typography>
      <Typography
        level="body-xs"
        component="pre"
        sx={{ m: 0, mt: 0.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'monospace' }}
        data-testid={`${testId}-message`}
      >
        {failureMessage(failure, hostKind)}
      </Typography>
      {nextStep && (
        <Typography level="body-sm" sx={{ mt: 0.75 }} data-testid={`${testId}-next-step`}>
          {nextStep}
        </Typography>
      )}
      {command && (
        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', mt: 1 }}>
          <Typography level="body-xs">Try it yourself:</Typography>
          <Typography level="body-xs" sx={{ fontFamily: 'monospace' }} data-testid={`${testId}-command`}>
            {command}
          </Typography>
          <CopyMessageButton text={command} label="Copy ssh command" testId={`${testId}-copy-btn`} />
        </Stack>
      )}
    </Sheet>
  );
}

const PHASE_LABEL: Record<
  Exclude<
    HostInstallProgress['phase'],
    'downloadingRuntime' | 'uploadingRuntime' | 'uploading' | 'done' | 'failed' | 'confirmationRequired' | 'removed'
  >,
  string
> = {
  preparing: 'Preparing',
  probing: 'Checking the machine',
  verifying: 'Verifying the upload',
  activating: 'Switching to the new version',
  restarting: 'Restarting the host',
  stopping: 'Stopping and removing the host',
};

const percent = (done: number, total: number | null): { value?: number } =>
  total !== null && total > 0 ? { value: Math.min(100, Math.round((done / total) * 100)) } : {};

const megabytes = (bytes: number): number => Math.round(bytes / 1_000_000);

/** "34 of 58 MB", or "34 MB" when the total is unknown. */
const amount = (done: number, total: number | null): string =>
  total !== null && total > 0 ? `${megabytes(done)} of ${megabytes(total)} MB` : `${megabytes(done)} MB`;

export function progressView(
  progress: HostInstallProgress | null,
  hostLabel?: string
): { text: string; value?: number } {
  if (!progress) return { text: 'Starting' };
  if (progress.phase === 'downloadingRuntime') {
    return {
      text: `Downloading runtime (${amount(progress.receivedBytes, progress.totalBytes)})`,
      ...percent(progress.receivedBytes, progress.totalBytes),
    };
  }
  if (progress.phase === 'uploadingRuntime') {
    return {
      text: `Copying runtime to ${hostLabel ?? 'the machine'} (${amount(progress.sentBytes, progress.totalBytes)})`,
      ...percent(progress.sentBytes, progress.totalBytes),
    };
  }
  if (progress.phase === 'uploading') return { text: 'Uploading', ...percent(progress.sentBytes, progress.totalBytes) };
  if (
    progress.phase === 'done' ||
    progress.phase === 'failed' ||
    progress.phase === 'confirmationRequired' ||
    progress.phase === 'removed'
  ) {
    return { text: 'Finishing' };
  }
  return { text: PHASE_LABEL[progress.phase] };
}

/** An install or update in flight, or the failure it ended in. Nothing for an idle host. */
export function HostOperationNotice({
  operation,
  route,
  testId,
  hostKind = 'remote',
  hostLabel,
  onDismiss,
}: {
  operation: HostOperation;
  route: SshHostRoute | null;
  testId: string;
  hostKind?: HostEntry['kind'];
  /** The host's name, for the step that copies the runtime to it. */
  hostLabel?: string;
  /** Clears a failed operation; without it the failure has no dismiss control. */
  onDismiss?: () => void;
}) {
  if (operation.status === 'running') {
    const { text, value } = progressView(operation.progress, hostLabel);
    return (
      <Stack spacing={0.5} data-testid={`${testId}-progress`}>
        <Typography level="body-xs">
          {OPERATION_LABEL[operation.kind].running}: {text}
        </Typography>
        <LinearProgress
          determinate={value !== undefined}
          value={value ?? 0}
          size="sm"
          aria-label={`${OPERATION_LABEL[operation.kind].noun} progress`}
        />
      </Stack>
    );
  }
  if (operation.status === 'failed')
    return (
      <Stack direction="row" spacing={0.5} sx={{ alignItems: 'flex-start' }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <HostErrorDetail
            failure={operation.failure}
            hostKind={hostKind}
            route={route}
            testId={testId}
            title={
              operation.kind === 'uninstall' && operation.failure.kind === 'installFailed'
                ? UNINSTALL_FAILED_TITLE
                : undefined
            }
          />
        </Box>
        {onDismiss && (
          <IconButton
            size="sm"
            variant="plain"
            aria-label="Dismiss error"
            onClick={onDismiss}
            data-testid="host-operation-dismiss-btn"
          >
            <CloseIcon />
          </IconButton>
        )}
      </Stack>
    );
  return null;
}
