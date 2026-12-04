import { Button, Stack, Typography } from '@mui/joy';
import type { AuditEntry } from '@bike4mind/common';
import { useAuditLog } from '@client/app/hooks/data/adminAuditLog';
import { DATETIME_COLUMN_WIDTH, DataTable, type DataColumn } from '../shared';

const AUDIT_FILTERS = { category: 'status' } as const;

const COLUMNS: readonly DataColumn<AuditEntry>[] = [
  { id: 'when', label: 'When', width: DATETIME_COLUMN_WIDTH, render: row => row.occurredAt.toLocaleString() },
  { id: 'actor', label: 'Who', width: '12rem', render: row => row.actor.name },
  { id: 'summary', label: 'What', wrap: true, render: row => row.summary },
  { id: 'target', label: 'Target', width: '14rem', render: row => row.target.displayName },
  {
    id: 'reason',
    label: 'Reason',
    wrap: true,
    render: row =>
      row.reason ?? (
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
          -
        </Typography>
      ),
  },
];

/** The admin log for status incidents, components and forced publishes. */
export function StatusLogView() {
  const query = useAuditLog(AUDIT_FILTERS);
  const rows = query.data?.pages.flatMap(page => page.entries) ?? [];
  return (
    <Stack gap={1.5}>
      <DataTable
        label="Status page admin log"
        testId="status-log-table"
        rows={rows}
        columns={COLUMNS}
        getRowId={row => row.id}
        loading={query.isLoading}
        error={query.isError ? 'Could not load the admin log.' : undefined}
        onRetry={() => void query.refetch()}
        empty={<Typography level="body-sm">No status page changes recorded.</Typography>}
        pagination={false}
        minWidth="56rem"
      />
      {query.hasNextPage && (
        <Stack alignItems="center">
          <Button
            variant="outlined"
            size="sm"
            loading={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
            data-testid="status-log-more-btn"
          >
            Load older entries
          </Button>
        </Stack>
      )}
    </Stack>
  );
}
