import { Alert, Stack, Typography } from '@mui/joy';
import type {
  DatabaseAtlasAlert,
  DatabaseAtlasMember,
  DatabaseAtlasMetric,
  DatabaseAtlasState,
  DatabaseAtlasView,
} from '@client/app/hooks/data/statusPage';
import { relativeTimeFormat } from '@client/app/utils/dateUtils';
import { formatBytes } from '@client/app/utils/folderTreeParser';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import { DataTable, EmptyState, Fact, SectionCard, StatusChip, type DataColumn } from '../shared';

const STATE_CHIPS: Record<DatabaseAtlasState, { tone: AdminStatusTone; label: string }> = {
  not_configured: { tone: 'neutral', label: 'Not configured' },
  pending: { tone: 'neutral', label: 'Loading' },
  ok: { tone: 'good', label: 'Connected' },
  access_denied: { tone: 'bad', label: 'Access denied' },
  rate_limited: { tone: 'warn', label: 'Rate limited' },
  cluster_not_found: { tone: 'warn', label: 'Cluster not found' },
  unavailable: { tone: 'bad', label: 'Unavailable' },
};

const ROLE_LABELS: Record<DatabaseAtlasMember['role'], string> = {
  primary: 'Primary',
  secondary: 'Secondary',
  arbiter: 'Arbiter',
  router: 'Router',
  config: 'Config server',
  standalone: 'Standalone',
  other: 'Other',
};

const age = (iso: string | null | undefined) => (iso ? relativeTimeFormat(new Date(iso)) : null);

function metricValue(metric: DatabaseAtlasMetric): string | null {
  if (metric.value === null) return null;
  if (metric.units === 'BYTES') return formatBytes(metric.value);
  if (metric.units === 'MEGABYTES') return formatBytes(metric.value * 1024 * 1024);
  if (metric.units === 'PERCENT') return `${metric.value.toFixed(1)}%`;
  if (metric.units === 'SCALAR_PER_SECOND') return `${metric.value.toFixed(1)}/s`;
  return metric.value.toLocaleString('en-US');
}

const memberColumns: readonly DataColumn<DatabaseAtlasMember>[] = [
  {
    id: 'host',
    label: 'Member',
    render: row => (
      <Typography level="body-sm" fontFamily="code" noWrap title={row.host}>
        {row.host}
      </Typography>
    ),
  },
  {
    id: 'role',
    label: 'Role',
    width: '9rem',
    render: row => (
      <StatusChip
        tone={row.role === 'primary' ? 'good' : 'neutral'}
        label={ROLE_LABELS[row.role]}
        data-testid={`status-atlas-member-role-${row.host}`}
      />
    ),
  },
  { id: 'version', label: 'Version', width: '7rem', render: row => row.version ?? '' },
];

const alertColumns: readonly DataColumn<DatabaseAtlasAlert>[] = [
  {
    id: 'event',
    label: 'Alert',
    wrap: true,
    render: row => (
      <Typography level="body-sm" fontFamily="code">
        {row.metric ? `${row.eventType} (${row.metric})` : row.eventType}
      </Typography>
    ),
  },
  { id: 'age', label: 'Opened', width: '9rem', render: row => age(row.createdAt) ?? '' },
];

const SectionError = ({ error, testId }: { error?: string; testId: string }) =>
  error ? (
    <Alert color="warning" variant="soft" sx={{ m: 1.5 }} data-testid={testId}>
      {error}
    </Alert>
  ) : null;

/** The optional Atlas section: shown only on a MongoDB Cloud connection. */
export function DatabaseAtlasCard({ atlas, onRetry }: { atlas: DatabaseAtlasView; onRetry: () => void }) {
  const chip = STATE_CHIPS[atlas.state];
  const header = (
    <StatusChip
      tone={chip.tone}
      label={atlas.stale ? `${chip.label} (cached)` : chip.label}
      data-testid="status-atlas-state"
    />
  );

  if (atlas.state === 'not_configured') {
    return (
      <SectionCard title="MongoDB Atlas" action={header} data-testid="status-atlas-card">
        <Fact label="Atlas" data-testid="status-atlas-not-configured">
          No Atlas service account is set for this stage. Driver checks above still work.
        </Fact>
      </SectionCard>
    );
  }

  const cluster = atlas.cluster;
  return (
    <Stack gap={2} data-testid="status-atlas">
      <SectionCard title="MongoDB Atlas" action={header} data-testid="status-atlas-card">
        {atlas.detail && (
          <Fact label="Status" data-testid="status-atlas-detail">
            {atlas.detail}
          </Fact>
        )}
        <Fact label="Cluster" data-testid="status-atlas-cluster">
          {cluster?.name}
        </Fact>
        <Fact label="Cluster state" data-testid="status-atlas-cluster-state">
          {cluster ? (cluster.paused ? 'Paused' : cluster.state) : null}
        </Fact>
        <Fact label="Tier">{cluster?.tier}</Fact>
        <Fact label="MongoDB version">{cluster?.version}</Fact>
        <Fact label="Latest backup" data-testid="status-atlas-backup">
          {atlas.backup.error ??
            (atlas.backup.value?.latestAt ? age(atlas.backup.value.latestAt) : cluster ? 'None found' : null)}
        </Fact>
        <Fact label="Fetched">{age(atlas.fetchedAt)}</Fact>
        {atlas.previewDatabases && (
          <Fact label="Preview databases" data-testid="status-atlas-previews">
            {atlas.previewDatabases.error ?? (atlas.previewDatabases.value?.join(', ') || 'None')}
          </Fact>
        )}
      </SectionCard>

      {cluster && (
        <>
          <SectionCard title="Atlas metrics" data-testid="status-atlas-metrics-card">
            {atlas.metrics.error ? (
              <Fact label="Metrics" data-testid="status-atlas-metrics-error">
                {atlas.metrics.error}
              </Fact>
            ) : (
              (atlas.metrics.value ?? []).map(metric => (
                <Fact key={metric.key} label={metric.label} data-testid={`status-atlas-metric-${metric.key}`}>
                  {metricValue(metric) === null
                    ? null
                    : `${metricValue(metric)}${metric.at ? `, ${age(metric.at)}` : ''}`}
                </Fact>
              ))
            )}
          </SectionCard>

          <SectionCard title="Atlas members" body="custom" data-testid="status-atlas-members-card">
            <DataTable<DatabaseAtlasMember>
              framed={false}
              rows={atlas.members}
              columns={memberColumns}
              getRowId={row => row.host}
              label="Atlas members"
              testId="status-atlas-members-table"
              onRetry={onRetry}
              pagination={false}
              minWidth="28rem"
              empty={<EmptyState title="No members reported" action={null} />}
            />
          </SectionCard>

          <SectionCard title="Open Atlas alerts" body="custom" data-testid="status-atlas-alerts-card">
            <Stack gap={0}>
              <SectionError error={atlas.alerts.error} testId="status-atlas-alerts-error" />
              <DataTable<DatabaseAtlasAlert>
                framed={false}
                rows={atlas.alerts.value ?? []}
                columns={alertColumns}
                getRowId={row => row.id}
                label="Open Atlas alerts"
                testId="status-atlas-alerts-table"
                onRetry={onRetry}
                pagination={false}
                minWidth="28rem"
                empty={<EmptyState title="No open alerts" action={null} />}
              />
            </Stack>
          </SectionCard>
        </>
      )}
    </Stack>
  );
}
