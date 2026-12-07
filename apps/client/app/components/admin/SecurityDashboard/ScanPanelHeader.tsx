import { useState, type ReactNode } from 'react';
import { Stack, Switch, Typography } from '@mui/joy';
import { useSecurityScanSchedule, useUpdateSecurityScanSchedule } from '@client/app/hooks/data/admin';
import { AdminPageHeader, AdminPermissionAction, StatusChip } from '../shared';
import { formatScanTime, isScanStale } from './scanTimes';

/** Marks a last run older than the stale threshold (scanTimes.ts); renders nothing for a fresh one. */
export function StaleChip({
  at,
  'data-testid': testId,
}: {
  at: string | Date | null | undefined;
  'data-testid'?: string;
}) {
  // Read once per mount: the threshold is in days, so the marker does not need a ticking clock.
  const [now] = useState(Date.now);
  if (!isScanStale(at, now)) return null;
  return <StatusChip tone="warn" label="Stale" data-testid={testId ?? 'security-scan-stale-chip'} />;
}

/** One muted fact in a scan panel's header line. */
export function ScanFact({ children, 'data-testid': testId }: { children: ReactNode; 'data-testid'?: string }) {
  return (
    <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid={testId}>
      {children}
    </Typography>
  );
}

export function LastRunFact({ at, testId }: { at: string | Date | null | undefined; testId: string }) {
  return (
    <>
      <ScanFact data-testid={testId}>Last run {formatScanTime(at)}</ScanFact>
      <StaleChip at={at} data-testid={`${testId}-stale`} />
    </>
  );
}

/**
 * The header every scan panel opens with: the scan's name, one line of facts (finding counts, last
 * run) passed as children, and its run control on the right.
 */
export function ScanPanelHeader({
  title,
  action,
  children,
  testId,
}: {
  title: string;
  action: ReactNode;
  children?: ReactNode;
  testId: string;
}) {
  return (
    <Stack gap={1} data-testid={testId}>
      <AdminPageHeader level="section" title={title} actions={action} />
      {children && (
        <Stack direction="row" flexWrap="wrap" alignItems="center" columnGap={1.5} rowGap={0.75}>
          {children}
        </Stack>
      )}
    </Stack>
  );
}

/** The weekly schedule switch of a scan that the scheduler can start; it applies when toggled. */
export function WeeklyScheduleToggle({ scanType, testId }: { scanType: 'web' | 'cloud'; testId: string }) {
  const { data: schedule } = useSecurityScanSchedule(scanType);
  const updateSchedule = useUpdateSecurityScanSchedule(scanType);
  return (
    <Stack direction="row" flexWrap="wrap" alignItems="center" columnGap={1.5} rowGap={0.5}>
      <AdminPermissionAction requirement="settings:manage">
        {blocked => (
          <Switch
            checked={schedule?.enabled ?? false}
            onChange={event => {
              if (!updateSchedule.isPending) updateSchedule.mutate({ enabled: event.target.checked });
            }}
            disabled={blocked || updateSchedule.isPending}
            slotProps={{ input: { 'aria-label': 'Weekly automated scan' } }}
            data-testid={testId}
          />
        )}
      </AdminPermissionAction>
      <Typography level="body-sm" sx={{ color: 'admin.ink' }}>
        Weekly automated scan
      </Typography>
      <ScanFact data-testid={`${testId}-detail`}>
        Every Sunday at 02:00 UTC.
        {schedule?.enabled && schedule.nextRunAt ? ` Next run ${formatScanTime(schedule.nextRunAt)}.` : ''}
      </ScanFact>
    </Stack>
  );
}
