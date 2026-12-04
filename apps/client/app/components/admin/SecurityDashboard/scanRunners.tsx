import { useState } from 'react';
import { Box, Button, Stack, Typography } from '@mui/joy';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import PlayArrowOutlinedIcon from '@mui/icons-material/PlayArrowOutlined';
import { toast } from 'sonner';
import { useAttackSimulationData, useRunAttackSimulation } from '@client/app/hooks/data/admin';
import { useSecurityScanCooldown, type SecurityScanCooldown } from '@client/app/hooks/useSecurityScanCooldown';
import { AdminPermissionAction } from '../shared';
import type { SecurityScan } from '../securityDashboardSearch';
import { useCloudScanRequest } from './CloudScanRequest';
import { ScheduledRun } from './ScheduledRun';
import { nextWeeklyRun, PROWLER_SCHEDULE, type WeeklyUtcSchedule } from './scanSchedule';
import { scanStartFailure } from './scanStartError';
import { SCAN_WORKFLOW_URLS } from './scanWorkflows';

export const ACTIVE_DEFENSE_COOLDOWN_MS = 30 * 60 * 1000;

/** A scan an admin starts from this page with a request. */
export type RequestScanRunner = {
  kind: 'request';
  /** The control's accessible name, e.g. "Run cloud baseline scan". */
  label: string;
  /** The button text in the scan's panel, e.g. "Run scan". */
  action: string;
  pending: boolean;
  /** Accepted and waiting for its result. */
  queued: boolean;
  /** "Available in 21 hours" while a cooldown holds the scan back; shown in place of the button. */
  cooldown: string | null;
  /** Any other reason the scan cannot start right now, shown on the disabled button. */
  blockedReason: string | null;
  /** Why the last start failed, kept until the next attempt. */
  error: string | null;
  start: () => void;
};

/** A scan started on its GitHub Actions workflow page, which the control links to. */
export type WorkflowScanRunner = {
  kind: 'workflow';
  /** The link's accessible name, e.g. "Start the website scan on GitHub". */
  label: string;
  href: string;
};

/** A scan that runs on a weekly slot from outside this page, so there is nothing to start here. */
export type ScheduledScanRunner = {
  kind: 'scheduled';
  schedule: WeeklyUtcSchedule;
};

/** How an admin starts one scan, or that it runs by itself; the summary row and the panel render the same one. */
export type ScanRunner = RequestScanRunner | WorkflowScanRunner | ScheduledScanRunner;

/** Why the scan's last start from this page failed; a scan started on GitHub reports there. */
export const scanStartError = (runner: ScanRunner): string | null => (runner.kind === 'request' ? runner.error : null);

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function cooldownText(cooldown: SecurityScanCooldown): string | null {
  if (!cooldown.cooldownActive) return null;
  return cooldown.remainingMs >= HOUR_MS
    ? `Available in ${plural(cooldown.hoursRemaining, 'hour')}`
    : `Available in ${plural(cooldown.minutesRemaining, 'minute')}`;
}

const LAST_RUN_LOADING = 'Available once the last run has loaded';

/**
 * The four scans' run controls. Call it once per Scans view and hand the result to the summary
 * table and the open panel, so a start, its cooldown and its failure read the same in both.
 */
export function useScanRunners(): Record<SecurityScan, ScanRunner> {
  const attack = useAttackSimulationData();
  const runCloud = useCloudScanRequest();
  const runProbes = useRunAttackSimulation();
  const [probesError, setProbesError] = useState<string | null>(null);

  const latestTerminalRun = attack.data?.runs?.find(run => run.status === 'completed' || run.status === 'failed');
  const probesCooldown = useSecurityScanCooldown(
    latestTerminalRun?.finishedAt ?? latestTerminalRun?.startedAt,
    ACTIVE_DEFENSE_COOLDOWN_MS
  );

  const startProbes = () => {
    setProbesError(null);
    runProbes.mutate(undefined, {
      onSuccess: () => toast.success('Active defense probes started.'),
      onError: error => {
        const message = scanStartFailure('Active defense probes', error);
        setProbesError(message);
        toast.error(message);
      },
    });
  };

  return {
    web: { kind: 'workflow', label: 'Start the website scan on GitHub', href: SCAN_WORKFLOW_URLS.web },
    cloud: {
      kind: 'request',
      label: runCloud.queued ? 'Cloud baseline scan queued' : 'Run cloud baseline scan',
      action: 'Run scan',
      pending: runCloud.pending,
      queued: runCloud.queued,
      cooldown: runCloud.queued || runCloud.pending ? null : cooldownText(runCloud.cooldown),
      blockedReason: runCloud.queued
        ? 'Cloud baseline scan queued; awaiting a new scan result'
        : runCloud.loading
          ? LAST_RUN_LOADING
          : null,
      error: runCloud.error,
      start: runCloud.start,
    },
    prowler: { kind: 'scheduled', schedule: PROWLER_SCHEDULE },
    'active-defense': {
      kind: 'request',
      label: 'Run active defense probes',
      action: 'Run probes',
      pending: runProbes.isPending,
      queued: false,
      cooldown: cooldownText(probesCooldown),
      blockedReason: !attack.data && !attack.isError ? LAST_RUN_LOADING : null,
      error: probesError,
      start: startProbes,
    },
  };
}

const stopRowClick = (event: { stopPropagation: () => void }) => event.stopPropagation();

/**
 * A scan's run control. A scan started here gets a visible button, or the cooldown in words while
 * one is active; a scan started on GitHub gets a link to its workflow page; a scheduled scan gets
 * quiet text, with its next run beside it in the panel (the summary table lists that itself). `row`
 * is the summary table cell, `panel` the scan's own header. `testId` is the stem: the button is
 * `<testId>-btn`, the cooldown text `<testId>-cooldown`, the link `<testId>-link`, the schedule text
 * `<testId>-schedule` and the panel's next run `<testId>-next`.
 */
export function RunScanControl({
  runner,
  placement,
  testId,
}: {
  runner: ScanRunner;
  placement: 'row' | 'panel';
  testId: string;
}) {
  const size = placement === 'row' ? 'sm' : 'md';
  if (runner.kind === 'scheduled') {
    const level = placement === 'row' ? 'body-md' : 'body-sm';
    return (
      <Stack direction="row" flexWrap="wrap" alignItems="center" columnGap={1.5} rowGap={0.25}>
        <Typography level={level} sx={{ color: 'admin.inkMuted' }} data-testid={`${testId}-schedule`}>
          Runs weekly
        </Typography>
        {placement === 'panel' && (
          <ScheduledRun
            at={nextWeeklyRun(runner.schedule, new Date()).toISOString()}
            level={level}
            testId={`${testId}-next`}
          />
        )}
      </Stack>
    );
  }
  if (runner.kind === 'workflow') {
    return (
      <Button
        component="a"
        href={runner.href}
        target="_blank"
        rel="noopener noreferrer"
        size={size}
        variant="outlined"
        color="neutral"
        endDecorator={<OpenInNewIcon />}
        aria-label={`${runner.label} (opens in a new tab)`}
        data-testid={`${testId}-link`}
      >
        Start on GitHub
      </Button>
    );
  }
  if (runner.cooldown) {
    return (
      <Typography
        level={placement === 'row' ? 'body-md' : 'body-sm'}
        sx={{ color: 'admin.inkMuted' }}
        data-testid={`${testId}-cooldown`}
      >
        {runner.cooldown}
      </Typography>
    );
  }
  return (
    // Keeps a click on the wrapper of a disabled button from also selecting the summary row.
    <Box component="span" onClick={stopRowClick} sx={{ display: 'inline-flex' }}>
      <AdminPermissionAction requirement="settings:manage" blockedReason={runner.blockedReason}>
        {disabled => (
          <Button
            size={size}
            variant="outlined"
            color="neutral"
            startDecorator={<PlayArrowOutlinedIcon />}
            aria-label={runner.label}
            disabled={disabled || runner.pending}
            loading={runner.pending}
            onClick={runner.start}
            data-testid={`${testId}-btn`}
          >
            {runner.queued ? 'Queued' : placement === 'row' ? 'Run' : runner.action}
          </Button>
        )}
      </AdminPermissionAction>
    </Box>
  );
}
