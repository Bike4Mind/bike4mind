import { useState, type ReactNode } from 'react';
import { Stack, Typography } from '@mui/joy';
import { AdminPageHeader, StatusChip } from '../shared';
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
