import type { ReactNode } from 'react';
import { Alert, Button, Stack, Tooltip, Typography } from '@mui/joy';
import {
  useStatusOpsSignals,
  type OpsAlarm,
  type OpsBreaker,
  type OpsCronFreshness,
  type OpsEcsService,
  type OpsExternalNow,
  type OpsExternalTransition,
  type OpsQueueSignal,
  type OpsSection,
} from '@client/app/hooks/data/statusPage';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import {
  DataTable,
  Dash,
  EmptyState,
  SectionCard,
  StatStrip,
  StatTile,
  StatusChip,
  formatUtc,
  relativeTime,
  type DataColumn,
} from '../shared';
import { ADMIN_REGION_GAP } from '../shared/adminStyles';

const muted = { color: 'admin.inkMuted' } as const;

export function formatAge(seconds: number | null): string {
  if (seconds === null) return '-';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86_400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86_400).toFixed(1)}d`;
}

const BREAKER_CHIPS: Record<OpsBreaker['state'], { tone: AdminStatusTone; label: string }> = {
  closed: { tone: 'good', label: 'Closed' },
  half_open: { tone: 'warn', label: 'Half open' },
  open: { tone: 'bad', label: 'Open' },
};

const CRON_CHIPS: Record<OpsCronFreshness['status'], { tone: AdminStatusTone; label: string }> = {
  fresh: { tone: 'good', label: 'Fresh' },
  stale: { tone: 'warn', label: 'Stale' },
  failing: { tone: 'bad', label: 'Failing' },
  never_ran: { tone: 'neutral', label: 'Never ran' },
};

const EXTERNAL_CHIPS: Record<OpsExternalTransition['state'], { tone: AdminStatusTone; label: string }> = {
  up: { tone: 'good', label: 'Up' },
  down: { tone: 'bad', label: 'Down' },
  unknown: { tone: 'neutral', label: 'Unknown' },
};

const EXTERNAL_NOW_LABELS: Record<OpsExternalNow['reading'], string> = {
  up: 'Up',
  down: 'Down',
  unknown: 'Not reporting',
};

const Time = ({ iso, now }: { iso: string | null; now: number }) => {
  if (!iso) return <Dash />;
  const date = new Date(iso);
  return (
    <Tooltip title={formatUtc(date)}>
      <Typography component="time" dateTime={date.toISOString()} tabIndex={0} level="body-sm" noWrap>
        {relativeTime(date, now)}
      </Typography>
    </Tooltip>
  );
};

function SignalTable<Row>({
  title,
  testId,
  section,
  columns,
  getRowId,
  emptyTitle,
  loading,
  failed,
  onRetry,
  minWidth,
}: {
  title: string;
  testId: string;
  section: OpsSection<Row> | undefined;
  columns: readonly DataColumn<Row>[];
  getRowId: (row: Row) => string;
  emptyTitle: string;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  minWidth: string;
}) {
  const notConfigured = section?.notConfigured === true;
  return (
    <SectionCard title={title} body="custom" data-testid={`${testId}-card`}>
      <Stack gap={0}>
        {section?.error && (
          <Alert color="warning" variant="soft" sx={{ m: 1.5 }} data-testid={`${testId}-error`}>
            {section.error}
          </Alert>
        )}
        <DataTable<Row>
          framed={false}
          rows={section?.items ?? []}
          columns={columns}
          getRowId={getRowId}
          label={title}
          testId={`${testId}-table`}
          rowTestId={row => `${testId}-row-${getRowId(row)}`}
          loading={loading}
          error={failed ? `Couldn't load ${title.toLowerCase()}.` : undefined}
          onRetry={onRetry}
          pagination={false}
          minWidth={minWidth}
          empty={
            <EmptyState
              title={notConfigured ? 'Not available on this deployment' : emptyTitle}
              action={
                <Button variant="outlined" color="neutral" onClick={onRetry} data-testid={`${testId}-refresh-btn`}>
                  Refresh
                </Button>
              }
            />
          }
        />
      </Stack>
    </SectionCard>
  );
}

const Name = ({ primary, secondary }: { primary: string; secondary?: ReactNode }) => (
  <Stack gap={0.25} sx={{ minWidth: 0 }}>
    <Typography level="body-sm" noWrap sx={{ color: 'admin.ink' }} title={primary}>
      {primary}
    </Typography>
    {secondary && (
      <Typography level="body-xs" sx={muted} fontFamily="code" noWrap>
        {secondary}
      </Typography>
    )}
  </Stack>
);

/** Live operational signals for support: queues, ECS tasks, breakers, alarms, scheduled jobs and external checks. */
export function OpsSignalsView() {
  const signals = useStatusOpsSignals(true);
  const data = signals.data;
  const now = signals.dataUpdatedAt || Date.parse(data?.generatedAt ?? '') || 0;
  const shared = {
    loading: signals.isPending,
    failed: !!signals.error,
    onRetry: () => void signals.refetch(),
  };

  // A failed or missing section has no items, which would count as 0 and read as "all clear".
  const known = (section: { error?: string; notConfigured?: true } | undefined, n: number | undefined) =>
    section?.error || section?.notConfigured ? null : n;
  const deadLetters = known(
    data?.queues,
    data?.queues.items.reduce((sum, row) => sum + (row.deadLetters ?? 0), 0)
  );
  const oldest = data?.queues.items.reduce<number | null>(
    (max, row) => (row.oldestAgeSec === null ? max : Math.max(max ?? 0, row.oldestAgeSec)),
    null
  );
  const openBreakers = known(data?.breakers, data?.breakers.items.filter(row => row.state !== 'closed').length);
  const unhealthyCrons = known(
    data?.crons,
    data?.crons.items.filter(row => row.status === 'stale' || row.status === 'failing').length
  );

  const queueColumns: readonly DataColumn<OpsQueueSignal>[] = [
    { id: 'queue', label: 'Queue', render: row => <Name primary={row.displayName} secondary={row.label} /> },
    {
      id: 'deadLetters',
      label: 'Dead letters',
      numeric: true,
      width: '8rem',
      render: row =>
        !row.deployed ? (
          <Typography level="body-sm" sx={muted}>
            Not on this stage
          </Typography>
        ) : row.deadLetters === null ? (
          <Dash />
        ) : row.deadLetters > 0 ? (
          <StatusChip tone="warn" label={String(row.deadLetters)} data-testid={`status-ops-dlq-${row.label}`} />
        ) : (
          '0'
        ),
      sortValue: row => row.deadLetters ?? -1,
    },
    {
      id: 'age',
      label: 'Oldest message',
      numeric: true,
      width: '9rem',
      render: row => (row.oldestAgeSec === null ? <Dash /> : formatAge(row.oldestAgeSec)),
      sortValue: row => row.oldestAgeSec ?? -1,
    },
  ];

  const ecsColumns: readonly DataColumn<OpsEcsService>[] = [
    { id: 'service', label: 'Service', render: row => <Name primary={row.label} /> },
    {
      id: 'tasks',
      label: 'Running / desired',
      width: '10rem',
      render: row => {
        if (row.missing) return <StatusChip tone="bad" label="Not found" />;
        const short = (row.running ?? 0) < (row.desired ?? 0);
        return (
          <StatusChip
            tone={short ? 'bad' : 'good'}
            label={`${row.running} / ${row.desired}`}
            data-testid={`status-ops-ecs-tasks-${row.label}`}
          />
        );
      },
    },
    {
      id: 'pending',
      label: 'Pending',
      numeric: true,
      width: '6rem',
      render: row => (row.pending === null ? <Dash /> : row.pending),
    },
    {
      id: 'rollout',
      label: 'Rollout',
      width: '9rem',
      render: row => (row.rolloutState ? <Typography level="body-sm">{row.rolloutState}</Typography> : <Dash />),
    },
  ];

  const breakerColumns: readonly DataColumn<OpsBreaker>[] = [
    {
      id: 'name',
      label: 'Breaker',
      render: row => (
        <Name primary={row.name} secondary={row.scope === 'integration' ? 'Integration' : 'This server (MCP)'} />
      ),
    },
    {
      id: 'state',
      label: 'State',
      width: '8rem',
      render: row => (
        <StatusChip {...BREAKER_CHIPS[row.state]} data-testid={`status-ops-breaker-${row.scope}-${row.name}`} />
      ),
    },
    {
      id: 'detail',
      label: 'Detail',
      wrap: true,
      render: row => {
        const mode = row.mode && row.mode !== 'auto' ? `Manual: ${row.mode.replace('_', ' ')}. ` : '';
        const text = `${mode}${row.detail ?? ''}`.trim();
        return text ? <Typography level="body-sm">{text}</Typography> : <Dash />;
      },
    },
  ];

  const alarmColumns: readonly DataColumn<OpsAlarm>[] = [
    { id: 'name', label: 'Alarm', render: row => <Name primary={row.name} /> },
    {
      id: 'since',
      label: 'In alarm since',
      width: '10rem',
      render: row => <Time iso={row.since} now={now} />,
      sortValue: row => row.since,
    },
  ];

  const cronColumns: readonly DataColumn<OpsCronFreshness>[] = [
    {
      id: 'name',
      label: 'Scheduled job',
      render: row => <Name primary={row.name} secondary={`Every ${formatAge(row.intervalSec)}`} />,
    },
    {
      id: 'status',
      label: 'Freshness',
      width: '8rem',
      render: row => <StatusChip {...CRON_CHIPS[row.status]} data-testid={`status-ops-cron-${row.name}`} />,
    },
    {
      id: 'succeeded',
      label: 'Last success',
      width: '9rem',
      render: row => <Time iso={row.lastSucceededAt} now={now} />,
    },
    {
      id: 'failed',
      label: 'Last failure',
      width: '12rem',
      render: row =>
        row.lastFailedAt ? (
          <Stack direction="row" gap={0.75} alignItems="center" sx={{ minWidth: 0 }}>
            <Time iso={row.lastFailedAt} now={now} />
            {row.lastErrorClass && (
              <Typography level="body-xs" sx={muted} fontFamily="code" noWrap>
                {row.lastErrorClass}
              </Typography>
            )}
          </Stack>
        ) : (
          <Dash />
        ),
    },
  ];

  const externalColumns: readonly DataColumn<OpsExternalTransition>[] = [
    { id: 'at', label: 'Changed', render: row => <Time iso={row.at} now={now} /> },
    {
      id: 'state',
      label: 'Reachability',
      width: '9rem',
      render: row => <StatusChip {...EXTERNAL_CHIPS[row.state]} />,
    },
  ];

  const value = (n: number | null | undefined, format: (v: number) => ReactNode = v => v) =>
    n === undefined || n === null ? <Dash /> : format(n);

  return (
    <Stack gap={ADMIN_REGION_GAP} sx={{ minWidth: 0 }} data-testid="status-ops-signals-view">
      <StatStrip aria-label="Ops signal key numbers">
        <StatTile label="Dead letters" value={value(deadLetters)} />
        <StatTile label="Oldest queued message" value={value(oldest, formatAge)} />
        <StatTile label="Alarms firing" value={value(known(data?.alarms, data?.alarms.items.length))} />
        <StatTile label="Breakers not closed" value={value(openBreakers)} />
        <StatTile label="Scheduled jobs behind" value={value(unhealthyCrons)} />
        <StatTile
          label="External check"
          value={data && !data.externalNow.error ? EXTERNAL_NOW_LABELS[data.externalNow.reading] : <Dash />}
        />
      </StatStrip>
      {data?.externalNow.disagrees && (
        <Alert color="warning" variant="soft" data-testid="status-ops-external-disagrees">
          External check disagrees: the off-app check reads {EXTERNAL_NOW_LABELS[data.externalNow.reading]} while the
          web app probes as {data.externalNow.webAppState?.replace('_', ' ')}. Only admins see this; the public page is
          unchanged.
        </Alert>
      )}
      <SignalTable
        title="Alarms firing"
        testId="status-ops-alarms"
        section={data?.alarms}
        columns={alarmColumns}
        getRowId={row => row.name}
        emptyTitle={data?.alarms.total ? `None of ${data.alarms.total} alarms is firing` : 'No alarms firing'}
        minWidth="32rem"
        {...shared}
      />
      <SignalTable
        title="Queues"
        testId="status-ops-queues"
        section={data?.queues}
        columns={queueColumns}
        getRowId={row => row.label}
        emptyTitle="No queues registered"
        minWidth="36rem"
        {...shared}
      />
      <SignalTable
        title="ECS services"
        testId="status-ops-ecs"
        section={data?.ecs}
        columns={ecsColumns}
        getRowId={row => row.label}
        emptyTitle="No ECS services"
        minWidth="40rem"
        {...shared}
      />
      <SignalTable
        title="Scheduled jobs"
        testId="status-ops-crons"
        section={data?.crons}
        columns={cronColumns}
        getRowId={row => row.name}
        emptyTitle="No scheduled jobs record a heartbeat"
        minWidth="44rem"
        {...shared}
      />
      <SignalTable
        title="Circuit breakers"
        testId="status-ops-breakers"
        section={data?.breakers}
        columns={breakerColumns}
        getRowId={row => `${row.scope}-${row.name}`}
        emptyTitle="No circuit breakers"
        minWidth="40rem"
        {...shared}
      />
      <SignalTable
        title="External check history"
        testId="status-ops-external"
        section={data?.external}
        columns={externalColumns}
        getRowId={row => row.at}
        emptyTitle="No changes in the last 30 days"
        minWidth="28rem"
        {...shared}
      />
    </Stack>
  );
}
