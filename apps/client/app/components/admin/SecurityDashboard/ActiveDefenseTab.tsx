import { Box, Button, Stack, Typography } from '@mui/joy';
import { useAttackSimulationData } from '@client/app/hooks/data/admin';
import { DataTable, ErrorState, SectionCard, StatusChip, UpdatingBar } from '../shared';
import { ADMIN_REGION_GAP } from '../shared/adminStyles';
import { LastRunFact, ScanFact, ScanPanelHeader } from './ScanPanelHeader';
import { RunScanControl, type ScanRunner } from './scanRunners';
import { formatScanTime } from './scanTimes';
import { SecurityFindingsTable } from './SecurityFindingsTable';
import { countSeverities, PRIORITY_LEVELS, SeverityPills } from './SeverityPills';

const ActiveDefenseTab = ({ runner }: { runner: ScanRunner }) => {
  const { data, isLoading, isFetching, error, refetch } = useAttackSimulationData();
  const latestRun = data?.runs?.[0];
  const runs = data?.runs ?? [];
  const findings = (data?.findings ?? []).map(finding => ({
    ...finding,
    id: finding.fingerprint,
    description: finding.details,
  }));
  const openFindings = findings.filter(finding => finding.status === 'new' || finding.status === 'persisting');

  return (
    <Stack gap={ADMIN_REGION_GAP} data-testid="active-defense-tab">
      <ScanPanelHeader
        title="Active defense"
        testId="active-defense-header"
        action={<RunScanControl runner={runner} placement="panel" testId="active-defense-run-now" />}
      >
        {!isLoading && data && (
          <>
            <SeverityPills
              counts={countSeverities(openFindings)}
              levels={PRIORITY_LEVELS}
              emptyLabel="No open findings"
              emptyLevel="body-sm"
              testId="active-defense-findings-summary"
            />
            {latestRun ? (
              <LastRunFact at={latestRun.startedAt} testId="active-defense-last-run" />
            ) : (
              <ScanFact data-testid="active-defense-last-run">Not run yet</ScanFact>
            )}
            {latestRun?.status === 'running' && <ScanFact>A run is in flight.</ScanFact>}
          </>
        )}
      </ScanPanelHeader>
      {error ? (
        <Box data-testid="active-defense-load-error">
          <ErrorState message="Failed to load attack simulation data." onRetry={() => void refetch()} />
        </Box>
      ) : (
        <Stack gap={2} sx={{ position: 'relative' }}>
          <UpdatingBar active={Boolean(data) && isFetching} testId="active-defense-updating" placement="overlay" />
          <SectionCard title={isLoading ? 'Active findings' : `Active findings (${findings.length})`} body="custom">
            {isLoading ? (
              <DataTable
                rows={[]}
                columns={[{ id: 'title', label: 'Finding', render: () => '' }]}
                getRowId={() => ''}
                label="Loading findings"
                loading
                framed={false}
                onRetry={() => void refetch()}
              />
            ) : (
              <SecurityFindingsTable
                rows={findings}
                testId="active-defense"
                framed={false}
                onRetry={() => void refetch()}
                renderDetail={finding => (
                  <>
                    <Typography>
                      {finding.endpoint} - {finding.category}
                    </Typography>
                    <StatusChip
                      tone={
                        finding.status === 'resolved'
                          ? 'good'
                          : finding.status === 'false_positive'
                            ? 'neutral'
                            : 'warn'
                      }
                      label={finding.status}
                    />
                    <Typography>First seen {formatScanTime(finding.firstSeenAt)}</Typography>
                    <Typography>Last seen {formatScanTime(finding.lastSeenAt)}</Typography>
                    {finding.githubIssueUrl?.startsWith('https://') && (
                      <Button
                        component="a"
                        href={finding.githubIssueUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        variant="plain"
                        data-testid="active-defense-issue-link"
                      >
                        View tracking issue
                      </Button>
                    )}
                  </>
                )}
              />
            )}
          </SectionCard>
          <SectionCard title="Run history" body="custom">
            <DataTable
              rows={runs}
              loading={isLoading}
              getRowId={run => run.runId}
              label="Probe run history"
              testId="active-defense-run-history-table"
              framed={false}
              minWidth="56rem"
              onRetry={() => void refetch()}
              columns={[
                { id: 'started', label: 'Started', width: '12rem', render: run => formatScanTime(run.startedAt) },
                { id: 'trigger', label: 'Trigger', width: '8rem', render: run => run.trigger },
                {
                  id: 'status',
                  label: 'Status',
                  width: '8rem',
                  render: run => (
                    <StatusChip
                      tone={run.status === 'completed' ? 'good' : run.status === 'failed' ? 'bad' : 'warn'}
                      label={run.status}
                    />
                  ),
                },
                { id: 'new', label: 'New', numeric: true, width: '5rem', render: run => run.findingCounts?.new ?? 0 },
                {
                  id: 'persisting',
                  label: 'Persisting',
                  numeric: true,
                  width: '6rem',
                  render: run => run.findingCounts?.persisting ?? 0,
                },
                {
                  id: 'resolved',
                  label: 'Resolved',
                  numeric: true,
                  width: '6rem',
                  render: run => run.findingCounts?.resolved ?? 0,
                },
                {
                  id: 'probes',
                  label: 'Probes',
                  numeric: true,
                  width: '5rem',
                  render: run => run.probesRun?.length ?? 0,
                },
                {
                  id: 'errors',
                  label: 'Errors',
                  wrap: true,
                  render: run => [run.error, ...(run.probeErrors ?? [])].filter(Boolean).join('; ') || '0',
                },
              ]}
            />
          </SectionCard>
        </Stack>
      )}
    </Stack>
  );
};

export default ActiveDefenseTab;
