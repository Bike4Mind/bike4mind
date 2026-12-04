import { useState } from 'react';
import { MenuItem, Stack, Typography } from '@mui/joy';
import { useStatusComponents, type StatusComponentRow } from '@client/app/hooks/data/adminStatusPage';
import { DataTable, RowActionsMenu, StatusChip, type DataColumn } from '../shared';
import { EditComponentDialog } from './EditComponentDialog';
import { HistoryCorrectionDialog } from './HistoryCorrectionDialog';
import { OverrideDialog, type OverrideMode } from './OverrideDialog';
import { ProbeHistoryDrawer } from './ProbeHistoryDrawer';
import {
  FULL_ADMIN_REASON,
  STATE_LABELS,
  STATE_TONES,
  activeOverride,
  automaticState,
  formatStamp,
  relativeTime,
  useStatusPermissions,
} from './statusPageModel';

type RowDialog = { kind: OverrideMode | 'edit' | 'correct'; slug: string };

const lastProbeAt = (component: StatusComponentRow) =>
  component.probes.reduce<string | null>(
    (latest, probe) => (latest === null || probe.lastResultAt > latest ? probe.lastResultAt : latest),
    null
  );

const COLUMNS: readonly DataColumn<StatusComponentRow>[] = [
  {
    id: 'name',
    label: 'Component',
    wrap: true,
    sortValue: row => row.order,
    render: row => (
      <Stack>
        <Typography level="body-sm" sx={{ color: 'admin.ink', fontWeight: 500 }}>
          {row.name}
        </Typography>
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted', fontFamily: 'monospace' }}>
          {row.publicSlug}
        </Typography>
      </Stack>
    ),
  },
  {
    id: 'visibility',
    label: 'Visibility',
    width: '7rem',
    render: row => <StatusChip tone="neutral" label={row.visibility} />,
  },
  {
    id: 'monitoring',
    label: 'Monitoring',
    width: '7rem',
    render: row => <StatusChip tone="neutral" label={row.monitoring} />,
  },
  {
    id: 'state',
    label: 'Automatic state',
    width: '11rem',
    render: row => {
      const state = automaticState(row);
      return (
        <StatusChip
          tone={STATE_TONES[state]}
          label={STATE_LABELS[state]}
          dot
          data-testid={`status-state-${row.publicSlug}`}
        />
      );
    },
  },
  {
    id: 'override',
    label: 'Pin or suppression',
    width: '14rem',
    wrap: true,
    render: row => {
      const override = activeOverride(row);
      if (!override)
        return (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            -
          </Typography>
        );
      return (
        <Typography level="body-xs" data-testid={`status-override-${row.publicSlug}`}>
          {override.kind === 'pin' && override.state ? `Pinned to ${STATE_LABELS[override.state]}` : 'Suppressed'} until{' '}
          {formatStamp(override.to)}
        </Typography>
      );
    },
  },
  { id: 'lastProbe', label: 'Last probe', width: '8rem', render: row => relativeTime(lastProbeAt(row)) },
  {
    id: 'failures',
    label: 'Failures',
    numeric: true,
    width: '6rem',
    render: row => row.probes.reduce((sum, probe) => sum + probe.fails, 0),
  },
];

export function ComponentsView({
  openSlug,
  onOpen,
}: {
  openSlug: string | undefined;
  onOpen: (slug: string | undefined) => void;
}) {
  const query = useStatusComponents();
  const { canManage, isFull } = useStatusPermissions();
  const [dialog, setDialog] = useState<RowDialog | null>(null);
  const rows = (query.data ?? []).filter(component => !component.retiredAt);
  const find = (slug: string | undefined) => rows.find(row => row.publicSlug === slug);
  const dialogComponent = find(dialog?.slug);
  const drawerComponent = find(openSlug);

  return (
    <>
      <DataTable
        label="Status page components"
        testId="status-components-table"
        rows={rows}
        columns={COLUMNS}
        getRowId={row => row.key}
        rowTestId={row => `status-component-row-${row.publicSlug}`}
        loading={query.isLoading}
        error={query.isError ? 'Could not load the components.' : undefined}
        onRetry={() => void query.refetch()}
        empty={<Typography level="body-sm">No components yet.</Typography>}
        onRowActivate={row => onOpen(row.publicSlug)}
        activeRowId={drawerComponent?.key}
        pagination={false}
        minWidth="56rem"
        rowActions={
          canManage
            ? row => (
                <RowActionsMenu
                  testId={`status-component-actions-${row.publicSlug}`}
                  ariaLabel={`Actions for ${row.name}`}
                  stopRowClick
                >
                  <MenuItem
                    onClick={() => setDialog({ kind: 'pin', slug: row.publicSlug })}
                    data-testid="status-action-pin"
                  >
                    Pin
                  </MenuItem>
                  <MenuItem
                    onClick={() => setDialog({ kind: 'suppress', slug: row.publicSlug })}
                    data-testid="status-action-suppress"
                  >
                    Suppress
                  </MenuItem>
                  <MenuItem
                    disabled={!activeOverride(row)}
                    onClick={() => setDialog({ kind: 'clear', slug: row.publicSlug })}
                    data-testid="status-action-clear"
                  >
                    Clear
                  </MenuItem>
                  <MenuItem
                    onClick={() => setDialog({ kind: 'edit', slug: row.publicSlug })}
                    data-testid="status-action-edit"
                  >
                    Edit component
                  </MenuItem>
                  <MenuItem
                    disabled={!isFull}
                    title={isFull ? undefined : FULL_ADMIN_REASON}
                    onClick={() => setDialog({ kind: 'correct', slug: row.publicSlug })}
                    data-testid="status-action-correct"
                  >
                    Correct history
                  </MenuItem>
                </RowActionsMenu>
              )
            : undefined
        }
      />
      {drawerComponent && <ProbeHistoryDrawer component={drawerComponent} onClose={() => onOpen(undefined)} />}
      {dialog &&
        dialogComponent &&
        (dialog.kind === 'pin' || dialog.kind === 'suppress' || dialog.kind === 'clear') && (
          <OverrideDialog mode={dialog.kind} component={dialogComponent} onClose={() => setDialog(null)} />
        )}
      {dialog?.kind === 'edit' && dialogComponent && (
        <EditComponentDialog component={dialogComponent} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'correct' && dialogComponent && isFull && (
        <HistoryCorrectionDialog component={dialogComponent} onClose={() => setDialog(null)} />
      )}
    </>
  );
}
