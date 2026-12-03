import { useEffect, useState } from 'react';
import { Alert, Skeleton, Stack, Tooltip, Typography } from '@mui/joy';
import {
  useAttackSimulationData,
  useIssueFilingStatus,
  useSecurityDashboardOverview,
  useSecurityDashboardProwler,
  useSecurityScanSchedules,
  type SecurityCheckSummary,
} from '@client/app/hooks/data/admin';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import { Dash, DataTable, formatUtc, RelativeTime, StatusChip, UpdatingBar } from '../shared';
import type { SecurityScan } from '../securityDashboardSearch';
import {
  ACTIVE_DEFENSE_SEVERITY,
  countAtOrAbove,
  describeIssueOutcome,
  latestFilingRun,
  type SeverityCounts,
} from './issueFiling';
import { hasIssueFilingPage } from './issueFilingPresence';
import { IssueFilingStatusLine } from './IssueFilingStatusLine';
import { StaleChip } from './ScanPanelHeader';
import { RunScanControl, scanStartError, type ScanRunner } from './scanRunners';
import { countSeverities, PRIORITY_LEVELS, SEVERITY_LEVELS, SeverityPills } from './SeverityPills';

type ScanState = { tone: AdminStatusTone; label: string };

type ScanSummaryRow = {
  id: SecurityScan;
  label: string;
  loading: boolean;
  /** Why the scan has no findings to show (never run, unavailable, disabled); null once it has a result. */
  noResult: ScanState | null;
  /** A run in flight or one that failed, which the finding counts cannot say. */
  runState: ScanState | null;
  lastRunAt: string | null;
  /** Findings by the levels this scan reports; null until the scan has a result. */
  counts: Partial<Record<string, number>> | null;
  levels: readonly string[];
  /** Findings by published severity, for the filing threshold; null until the scan has a result. */
  severityCounts: SeverityCounts | null;
  /** null: no schedule, so the scan only runs when started by hand. */
  nextRunAt: string | null;
  /** The schedules failed to load, so a missing next run does not mean manual. */
  nextRunUnavailable?: boolean;
  /** The schedules have not arrived yet, so the next run is not known. */
  nextRunLoading?: boolean;
};

const NOT_RUN: ScanState = { tone: 'neutral', label: 'Not run' };
const UNAVAILABLE: ScanState = { tone: 'neutral', label: 'Unavailable' };
const DISABLED: ScanState = { tone: 'neutral', label: 'Disabled' };

/** "Scheduled in 3 days" for a time ahead; a time already passed reads as pending. */
function scheduledLabel(date: Date, now: number): string {
  const seconds = Math.round((date.getTime() - now) / 1000);
  if (seconds <= 0) return 'Scheduled run pending';
  const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  if (seconds < 3600) return `Scheduled ${formatter.format(Math.max(1, Math.round(seconds / 60)), 'minute')}`;
  if (seconds < 86400) return `Scheduled ${formatter.format(Math.round(seconds / 3600), 'hour')}`;
  return `Scheduled ${formatter.format(Math.round(seconds / 86400), 'day')}`;
}

/** The next scheduled run beside the run control; nothing for a scan that only runs by hand. */
function ScheduledRun({ at, unavailable, testId }: { at: string | null; unavailable?: boolean; testId: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  if (unavailable) {
    return (
      <Typography level="body-md" sx={{ color: 'admin.inkMuted' }} data-testid={testId}>
        Schedule unavailable
      </Typography>
    );
  }
  const date = at ? new Date(at) : undefined;
  if (!date || Number.isNaN(date.getTime())) return null;
  return (
    <Tooltip title={formatUtc(date)}>
      <Typography
        component="time"
        dateTime={date.toISOString()}
        tabIndex={0}
        level="body-md"
        sx={{ color: 'admin.inkMuted' }}
        data-testid={testId}
      >
        {scheduledLabel(date, now)}
      </Typography>
    </Tooltip>
  );
}

function MutedText({ children, testId }: { children: string; testId: string }) {
  return (
    <Typography component="span" level="body-md" sx={{ color: 'admin.inkMuted' }} data-testid={testId}>
      {children}
    </Typography>
  );
}

function FiledCell({
  scan,
  filing,
  unfiled,
}: {
  scan: SecurityScan;
  filing: ReturnType<typeof useIssueFilingStatus>;
  /** The scan's findings at or above the filing threshold; null when unknown. */
  unfiled: number | null;
}) {
  const testId = `security-scans-summary-${scan}-issues`;
  if (!filing.data) {
    if (filing.data === undefined && !filing.isError) return <Skeleton variant="text" level="body-sm" width="10ch" />;
    return <MutedText testId={testId}>Unavailable</MutedText>;
  }
  if (!filing.data.enabled && unfiled) {
    return (
      <Typography component="span" level="body-md" data-testid={testId}>
        {unfiled} not filed, filing is off
      </Typography>
    );
  }
  const run = latestFilingRun(filing.data.latestRunPerSource ?? [], scan);
  if (!run) return <MutedText testId={testId}>Never filed</MutedText>;
  // The filing run is dated because it can be older than the scan's last run: a scan with nothing
  // at or above the threshold sends no findings, so it records no run of its own.
  return (
    <Typography component="span" level="body-md" data-testid={testId}>
      {describeIssueOutcome(run)}, <RelativeTime at={run.startedAt} />
    </Typography>
  );
}

function checkRow(
  id: 'web' | 'cloud',
  label: string,
  check: SecurityCheckSummary | undefined,
  overview: { loading: boolean; failed: boolean },
  nextRunAt: string | null,
  nextRunUnavailable: boolean,
  nextRunLoading: boolean
): ScanSummaryRow {
  const ran = Boolean(check?.lastCheckedAt);
  const noResult = overview.failed ? UNAVAILABLE : !ran ? NOT_RUN : check?.status === 'disabled' ? DISABLED : null;
  return {
    id,
    label,
    loading: overview.loading,
    noResult,
    runState: null,
    lastRunAt: check?.lastCheckedAt ?? null,
    counts: check && ran ? check.severityCounts : null,
    levels: SEVERITY_LEVELS,
    severityCounts: check && ran ? check.severityCounts : null,
    nextRunAt,
    nextRunUnavailable,
    nextRunLoading,
  };
}

/**
 * One row per scan type with its latest result, its run control and, when the Issue filing page is
 * installed, the outcome of its latest filing run under a filing status line. Selecting a row opens
 * that scan's panel below. A start that failed stays under the table until the next attempt. The
 * weekly schedules stay in the panels.
 */
export function ScanSummaryTable({
  activeScan,
  onSelect,
  runners,
}: {
  activeScan: SecurityScan;
  onSelect: (scan: SecurityScan) => void;
  runners: Record<SecurityScan, ScanRunner>;
}) {
  const overview = useSecurityDashboardOverview();
  const schedules = useSecurityScanSchedules();
  const prowler = useSecurityDashboardProwler();
  const attack = useAttackSimulationData();
  const filingInstalled = hasIssueFilingPage();
  const filing = useIssueFilingStatus(filingInstalled);

  const overviewState = { loading: !overview.data && !overview.isError, failed: !overview.data && overview.isError };
  const checks = overview.data?.checks ?? [];
  const schedulesFailed = !schedules.data && schedules.isError;
  const schedulesLoading = !schedules.data && !schedules.isError;
  const scheduled = (key: 'web' | 'cloud') => {
    const schedule = schedules.data?.[key];
    return schedule?.enabled && schedule.nextRunAt ? schedule.nextRunAt : null;
  };

  const prowlerSnapshot = prowler.data;
  const prowlerCounts = prowlerSnapshot ? countSeverities(prowlerSnapshot.findings ?? []) : null;
  const latestRun = attack.data?.runs?.[0];
  const openFindings = (attack.data?.findings ?? []).filter(
    finding => finding.status === 'new' || finding.status === 'persisting'
  );
  const probesRunState = (): ScanState | null => {
    if (latestRun?.status === 'running') return { tone: 'info', label: 'Running' };
    if (latestRun?.status === 'failed') return { tone: 'bad', label: 'Run failed' };
    return null;
  };

  const rows: ScanSummaryRow[] = [
    checkRow(
      'web',
      'Website',
      checks.find(check => check.id === 'web'),
      overviewState,
      scheduled('web'),
      schedulesFailed,
      schedulesLoading
    ),
    checkRow(
      'cloud',
      'Cloud baseline',
      checks.find(check => check.id === 'cloud'),
      overviewState,
      scheduled('cloud'),
      schedulesFailed,
      schedulesLoading
    ),
    {
      id: 'prowler',
      label: 'Prowler',
      loading: !prowlerSnapshot && prowler.isLoading,
      noResult: prowlerSnapshot
        ? prowlerSnapshot.status === 'disabled'
          ? DISABLED
          : null
        : prowler.isError
          ? UNAVAILABLE
          : NOT_RUN,
      runState: null,
      lastRunAt: prowlerSnapshot?.checkedAt ?? null,
      counts: prowlerCounts,
      levels: SEVERITY_LEVELS,
      severityCounts: prowlerCounts,
      nextRunAt: null,
    },
    {
      id: 'active-defense',
      label: 'Active defense',
      loading: !attack.data && attack.isLoading,
      noResult: !attack.data && attack.isError ? UNAVAILABLE : !latestRun ? NOT_RUN : null,
      runState: probesRunState(),
      lastRunAt: latestRun ? String(latestRun.startedAt) : null,
      counts: latestRun ? countSeverities(openFindings) : null,
      levels: PRIORITY_LEVELS,
      severityCounts: latestRun
        ? countSeverities(openFindings.map(finding => ({ severity: ACTIVE_DEFENSE_SEVERITY[finding.severity] })))
        : null,
      nextRunAt: null,
    },
  ];

  const threshold = filing.data?.severityThreshold;
  const unfiledFor = (row: ScanSummaryRow) =>
    threshold && row.severityCounts ? countAtOrAbove(row.severityCounts, threshold) : null;
  const known = rows.map(unfiledFor).filter((count): count is number => count !== null);
  const unfiledTotal = known.length > 0 ? known.reduce((sum, count) => sum + count, 0) : null;

  const allLoaded = !schedulesLoading && rows.every(row => !row.loading);
  const queries = filingInstalled
    ? [overview, schedules, prowler, attack, filing]
    : [overview, schedules, prowler, attack];
  const refreshing = queries.some(query => query.isFetching && Boolean(query.data));
  const failedStarts = rows.flatMap(row => {
    const error = scanStartError(runners[row.id]);
    return error ? [{ id: row.id, error }] : [];
  });

  return (
    <Stack gap={1}>
      {filingInstalled && <IssueFilingStatusLine status={filing.data} unfiledCount={unfiledTotal} />}
      <UpdatingBar active={allLoaded && refreshing} testId="security-scans-summary-updating" />
      <DataTable
        label="Scans"
        testId="security-scans-summary-table"
        rows={rows}
        getRowId={row => row.id}
        rowTestId={row => `security-scans-summary-${row.id}-row`}
        activeRowId={activeScan}
        onRowActivate={row => onSelect(row.id)}
        onRetry={() => {
          for (const query of queries) void query.refetch();
        }}
        pagination={false}
        minWidth={filingInstalled ? '64rem' : '50rem'}
        maxHeight="none"
        columns={[
          { id: 'scan', label: 'Scan', width: '10rem', render: row => row.label },
          {
            id: 'last-run',
            label: 'Last run',
            width: '14rem',
            wrap: true,
            render: row =>
              row.loading ? (
                <Skeleton variant="text" level="body-sm" width="10ch" />
              ) : (
                <Stack direction="row" flexWrap="wrap" alignItems="center" gap={0.75}>
                  {row.lastRunAt ? <RelativeTime at={row.lastRunAt} /> : <Dash title="Not run" />}
                  <StaleChip at={row.lastRunAt} data-testid={`security-scans-summary-${row.id}-stale`} />
                  {row.runState && (
                    <StatusChip
                      tone={row.runState.tone}
                      label={row.runState.label}
                      data-testid={`security-scans-summary-${row.id}-run-state`}
                    />
                  )}
                </Stack>
              ),
          },
          {
            id: 'findings',
            label: 'Findings',
            wrap: true,
            render: row =>
              row.loading ? (
                <Skeleton variant="text" level="body-sm" width="12ch" />
              ) : row.noResult || !row.counts ? (
                <MutedText testId={`security-scans-summary-${row.id}-status`}>
                  {(row.noResult ?? NOT_RUN).label}
                </MutedText>
              ) : (
                <SeverityPills
                  counts={row.counts}
                  levels={row.levels}
                  testId={`security-scans-summary-${row.id}-findings`}
                />
              ),
          },
          ...(filingInstalled
            ? [
                {
                  id: 'filed',
                  label: 'Filed',
                  width: '14rem',
                  wrap: true,
                  render: (row: ScanSummaryRow) => (
                    <FiledCell scan={row.id} filing={filing} unfiled={unfiledFor(row)} />
                  ),
                },
              ]
            : []),
          {
            id: 'next-run',
            label: 'Next run',
            width: '16rem',
            wrap: true,
            render: row => (
              <Stack direction="row" flexWrap="wrap" alignItems="center" columnGap={1.5} rowGap={0.25}>
                <RunScanControl
                  runner={runners[row.id]}
                  placement="row"
                  testId={`security-scans-summary-${row.id}-run`}
                />
                {row.nextRunLoading ? (
                  <Skeleton variant="text" level="body-sm" width="8ch" />
                ) : (
                  <ScheduledRun
                    at={row.nextRunAt}
                    unavailable={row.nextRunUnavailable}
                    testId={`security-scans-summary-${row.id}-next`}
                  />
                )}
              </Stack>
            ),
          },
        ]}
      />
      {failedStarts.map(({ id, error }) => (
        <Alert key={id} size="sm" color="danger" role="alert" data-testid={`security-scans-summary-${id}-start-error`}>
          {error}
        </Alert>
      ))}
    </Stack>
  );
}
