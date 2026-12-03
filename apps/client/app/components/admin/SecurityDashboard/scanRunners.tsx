import { useState } from 'react';
import { Box, Button, Typography } from '@mui/joy';
import PlayArrowOutlinedIcon from '@mui/icons-material/PlayArrowOutlined';
import type { UseMutateFunction } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  useAttackSimulationData,
  useRunAttackSimulation,
  useRunWebSecurityScan,
  useSecurityDashboardOverview,
  useSecurityDashboardProwler,
} from '@client/app/hooks/data/admin';
import { useSecurityScanCooldown, type SecurityScanCooldown } from '@client/app/hooks/useSecurityScanCooldown';
import { AdminPermissionAction } from '../shared';
import type { SecurityScan } from '../securityDashboardSearch';
import { useCloudScanRequest } from './CloudScanRequest';
import { useProwlerScanRequest } from './ProwlerScanRequest';
import { scanStartFailure } from './scanStartError';

export const ACTIVE_DEFENSE_COOLDOWN_MS = 30 * 60 * 1000;

/** How an admin starts one scan; the summary row and the scan's panel render the same one. */
export type ScanRunner = {
  /** The control's accessible name, e.g. "Run website scan". */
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

type LocalScan = 'web' | 'active-defense';

/**
 * The four scans' run controls. Call it once per Scans view and hand the result to the summary
 * table and the open panel, so a start, its cooldown and its failure read the same in both.
 */
export function useScanRunners(): Record<SecurityScan, ScanRunner> {
  const overview = useSecurityDashboardOverview();
  const prowler = useSecurityDashboardProwler();
  const attack = useAttackSimulationData();
  const runWeb = useRunWebSecurityScan();
  const runCloud = useCloudScanRequest();
  const runProwler = useProwlerScanRequest();
  const runProbes = useRunAttackSimulation();
  const [startErrors, setStartErrors] = useState<Partial<Record<LocalScan, string>>>({});

  const webCheck = overview.data?.checks?.find(check => check.id === 'web');
  const latestTerminalRun = attack.data?.runs?.find(run => run.status === 'completed' || run.status === 'failed');
  const webCooldown = useSecurityScanCooldown(webCheck?.lastCheckedAt);
  const prowlerCooldown = useSecurityScanCooldown(prowler.data?.checkedAt);
  const probesCooldown = useSecurityScanCooldown(
    latestTerminalRun?.finishedAt ?? latestTerminalRun?.startedAt,
    ACTIVE_DEFENSE_COOLDOWN_MS
  );

  const startLocal =
    <Data,>(scan: LocalScan, mutate: UseMutateFunction<Data, Error, void>, scanName: string, started: string) =>
    () => {
      setStartErrors(errors => ({ ...errors, [scan]: undefined }));
      mutate(undefined, {
        onSuccess: () => toast.success(started),
        onError: error => {
          const message = scanStartFailure(scanName, error);
          setStartErrors(errors => ({ ...errors, [scan]: message }));
          toast.error(message);
        },
      });
    };

  return {
    web: {
      label: 'Run website scan',
      action: 'Run scan',
      pending: runWeb.isPending,
      queued: false,
      cooldown: cooldownText(webCooldown),
      blockedReason: !overview.data && !overview.isError ? LAST_RUN_LOADING : null,
      error: startErrors.web ?? null,
      start: startLocal(
        'web',
        runWeb.mutate,
        'Website scan',
        'Website scan queued. Results appear here when it finishes.'
      ),
    },
    cloud: {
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
    prowler: {
      label: runProwler.queued ? 'Prowler scan queued' : 'Run Prowler scan',
      action: 'Run scan',
      pending: runProwler.pending,
      queued: runProwler.queued,
      cooldown: runProwler.queued || runProwler.pending ? null : cooldownText(prowlerCooldown),
      blockedReason: runProwler.queued
        ? 'Prowler scan queued; awaiting a new audit result'
        : prowler.data === undefined && !prowler.isError
          ? LAST_RUN_LOADING
          : null,
      error: runProwler.error,
      start: runProwler.start,
    },
    'active-defense': {
      label: 'Run active defense probes',
      action: 'Run probes',
      pending: runProbes.isPending,
      queued: false,
      cooldown: cooldownText(probesCooldown),
      blockedReason: !attack.data && !attack.isError ? LAST_RUN_LOADING : null,
      error: startErrors['active-defense'] ?? null,
      start: startLocal('active-defense', runProbes.mutate, 'Active defense probes', 'Active defense probes started.'),
    },
  };
}

const stopRowClick = (event: { stopPropagation: () => void }) => event.stopPropagation();

/**
 * A scan's run control: the cooldown in words while one is active, else a visible button. `row`
 * is the summary table cell, `panel` the scan's own header. `testId` is the stem: the button is
 * `<testId>-btn` and the cooldown text `<testId>-cooldown`.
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
            size={placement === 'row' ? 'sm' : 'md'}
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
