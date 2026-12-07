import { Alert, Button, Stack, Typography } from '@mui/joy';
import { useStatusDatabase, type DatabaseDriverCheck, type DatabaseMember } from '@client/app/hooks/data/statusPage';
import { formatBytes } from '@client/app/utils/folderTreeParser';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import {
  DataTable,
  Dash,
  EmptyState,
  ErrorState,
  Fact,
  SectionCard,
  StatStrip,
  StatTile,
  StatusChip,
  type DataColumn,
} from '../shared';
import { ADMIN_REGION_GAP } from '../shared/adminStyles';
import { DatabaseAtlasCard } from './DatabaseAtlasCard';

const CHECK_CHIPS: Record<DatabaseDriverCheck['state'], { tone: AdminStatusTone; label: string }> = {
  pass: { tone: 'good', label: 'Pass' },
  warn: { tone: 'warn', label: 'Warning' },
  fail: { tone: 'bad', label: 'Fail' },
  info: { tone: 'neutral', label: 'Info' },
};

const ROLE_LABELS: Record<DatabaseMember['role'], string> = {
  primary: 'Primary',
  secondary: 'Secondary',
  passive: 'Passive',
  arbiter: 'Arbiter',
  router: 'Router',
  standalone: 'Standalone',
};

const TOPOLOGY_LABELS = {
  replica_set: 'Replica set',
  sharded: 'Sharded cluster',
  standalone: 'Standalone',
  load_balanced: 'Load balanced',
} as const;

const bytes = (n: number | null | undefined) => (n === null || n === undefined ? null : formatBytes(n));
const count = (n: number | null | undefined) => (n === null || n === undefined ? null : n.toLocaleString('en-US'));

const SectionError = ({ error, testId }: { error?: string; testId: string }) =>
  error ? (
    <Alert color="warning" variant="soft" sx={{ m: 1.5 }} data-testid={testId}>
      {error}
    </Alert>
  ) : null;

/** Database health for settings managers: ping latency, topology, size, driver settings and checks. */
export function DatabaseView() {
  const query = useStatusDatabase(true);
  const data = query.data;

  if (query.error) {
    return (
      <ErrorState
        message="Couldn't load the database view."
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }

  const topology = data?.topology.value;
  const size = data?.size.value;
  const driver = data?.driver;

  const memberColumns: readonly DataColumn<DatabaseMember>[] = [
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
          data-testid={`status-database-member-role-${row.host}`}
        />
      ),
    },
  ];

  const checkColumns: readonly DataColumn<DatabaseDriverCheck>[] = [
    {
      id: 'label',
      label: 'Check',
      width: '12rem',
      render: row => <Typography level="body-sm">{row.label}</Typography>,
    },
    {
      id: 'state',
      label: 'Result',
      width: '8rem',
      render: row => <StatusChip {...CHECK_CHIPS[row.state]} data-testid={`status-database-check-${row.key}`} />,
    },
    { id: 'detail', label: 'Detail', wrap: true, render: row => <Typography level="body-sm">{row.detail}</Typography> },
  ];

  return (
    <Stack gap={ADMIN_REGION_GAP} sx={{ minWidth: 0 }} data-testid="status-database-view">
      {data && !data.connected && (
        <Alert color="danger" data-testid="status-database-disconnected">
          This server is not connected to the database.
        </Alert>
      )}
      <StatStrip aria-label="Database key numbers">
        <StatTile
          label="Ping latency"
          value={data?.ping.value ? `${data.ping.value.medianMs} ms` : <Dash />}
          comparison={data?.ping.value ? `median of ${data.ping.value.samplesMs.length}` : undefined}
        />
        <StatTile label="Topology" value={topology ? TOPOLOGY_LABELS[topology.kind] : <Dash />} />
        <StatTile label="Database size" value={bytes(size?.totalSize) ?? <Dash />} />
        <StatTile
          label="Hosting"
          value={
            data ? (
              <StatusChip
                tone={data.hosting === 'mongodb_cloud' ? 'info' : 'neutral'}
                label={data.hosting === 'mongodb_cloud' ? 'MongoDB Cloud' : 'Self-managed'}
                data-testid="status-database-hosting"
              />
            ) : (
              <Dash />
            )
          }
        />
      </StatStrip>

      <SectionCard title="Driver checks" body="custom" data-testid="status-database-checks-card">
        <DataTable<DatabaseDriverCheck>
          framed={false}
          rows={data?.checks ?? []}
          columns={checkColumns}
          getRowId={row => row.key}
          label="Driver checks"
          testId="status-database-checks-table"
          rowTestId={row => `status-database-checks-row-${row.key}`}
          loading={query.isPending}
          onRetry={() => void query.refetch()}
          pagination={false}
          minWidth="36rem"
          empty={
            <EmptyState
              title="No checks ran"
              action={
                <Button
                  variant="outlined"
                  color="neutral"
                  onClick={() => void query.refetch()}
                  data-testid="status-database-checks-refresh-btn"
                >
                  Refresh
                </Button>
              }
            />
          }
        />
      </SectionCard>

      <SectionCard title="Topology" body="custom" data-testid="status-database-topology-card">
        <Stack gap={0}>
          <SectionError error={data?.topology.error} testId="status-database-topology-error" />
          {topology?.setName && (
            <Typography level="body-sm" sx={{ px: 2, pt: 1.5, color: 'admin.inkMuted' }}>
              Replica set <code>{topology.setName}</code>
            </Typography>
          )}
          <DataTable<DatabaseMember>
            framed={false}
            rows={topology?.members ?? []}
            columns={memberColumns}
            getRowId={row => row.host}
            label="Database members"
            testId="status-database-members-table"
            rowTestId={row => `status-database-member-${row.host}`}
            loading={query.isPending}
            onRetry={() => void query.refetch()}
            pagination={false}
            minWidth="28rem"
            empty={
              <EmptyState
                title="No members to show"
                action={
                  <Button
                    variant="outlined"
                    color="neutral"
                    onClick={() => void query.refetch()}
                    data-testid="status-database-refresh-btn"
                  >
                    Refresh
                  </Button>
                }
              />
            }
          />
        </Stack>
      </SectionCard>

      <SectionCard title="Size" data-testid="status-database-size-card">
        {data?.size.error ? (
          <Fact label="Database size" data-testid="status-database-size-error">
            {data.size.error}
          </Fact>
        ) : (
          <>
            <Fact label="Database">{size?.name}</Fact>
            <Fact label="Collections">{count(size?.collections)}</Fact>
            <Fact label="Documents">{count(size?.objects)}</Fact>
            <Fact label="Data">{bytes(size?.dataSize)}</Fact>
            <Fact label="Storage">{bytes(size?.storageSize)}</Fact>
            <Fact label="Indexes">{bytes(size?.indexSize)}</Fact>
            <Fact label="Total" data-testid="status-database-size-total">
              {bytes(size?.totalSize)}
            </Fact>
          </>
        )}
      </SectionCard>

      <SectionCard title="Driver" data-testid="status-database-driver-card">
        <Fact label="Driver" data-testid="status-database-driver-version">
          {driver ? `${driver.name} ${driver.version ?? ''}`.trim() : null}
        </Fact>
        <Fact label="Mongoose">{driver?.odmVersion}</Fact>
        <Fact label="Server version">{driver?.serverVersion}</Fact>
        <Fact label="Connection string">{driver ? (driver.srv ? 'SRV record' : 'Host list') : null}</Fact>
        <Fact label="Server selection timeout">
          {driver ? `${driver.serverSelectionTimeoutMS.toLocaleString('en-US')} ms` : null}
        </Fact>
        <Fact label="Compression">{driver ? driver.compressors.join(', ') || 'None' : null}</Fact>
      </SectionCard>

      {data?.hosting === 'mongodb_cloud' && data.atlas && (
        <DatabaseAtlasCard atlas={data.atlas} onRetry={() => void query.refetch()} />
      )}
    </Stack>
  );
}
