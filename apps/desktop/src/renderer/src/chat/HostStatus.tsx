import Box from '@mui/joy/Box';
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
}: {
  failure: HostConnectFailure | HostInstallFailure;
  hostKind?: HostEntry['kind'];
  /** Replaces failureTitle's, for a failure whose kind alone does not say what was attempted. */
  title?: string;
  /** How the machine is reached; its ssh command is offered to reproduce the failure. */
  route: SshHostRoute | null;
  testId: string;
}) {
  const command = route ? sshRouteCommand(route) : null;
  const nextStep = failureNextStep(failure);
  return (
    <Sheet variant="soft" color="danger" sx={{ borderRadius: 'sm', p: 1.25 }} data-testid={testId}>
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
  Exclude<HostInstallProgress['phase'], 'uploading' | 'done' | 'failed' | 'confirmationRequired' | 'removed'>,
  string
> = {
  preparing: 'Preparing',
  probing: 'Checking the machine',
  verifying: 'Verifying the upload',
  activating: 'Switching to the new version',
  restarting: 'Restarting the host',
  stopping: 'Stopping and removing the host',
};

function progressView(progress: HostInstallProgress | null): { text: string; value?: number } {
  if (!progress) return { text: 'Starting' };
  if (progress.phase === 'uploading') {
    const value = progress.totalBytes > 0 ? Math.round((progress.sentBytes / progress.totalBytes) * 100) : undefined;
    return { text: 'Uploading', ...(value === undefined ? {} : { value }) };
  }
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
}: {
  operation: HostOperation;
  route: SshHostRoute | null;
  testId: string;
  hostKind?: HostEntry['kind'];
}) {
  if (operation.status === 'running') {
    const { text, value } = progressView(operation.progress);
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
    );
  return null;
}
