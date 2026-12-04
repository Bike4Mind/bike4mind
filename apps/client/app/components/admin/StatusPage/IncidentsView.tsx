import { useState } from 'react';
import { Typography } from '@mui/joy';
import {
  useStatusIncidents,
  type StatusIncidentListState,
  type StatusIncidentRow,
} from '@client/app/hooks/data/adminStatusPage';
import { DataTable, StatusChip, ViewTabs, type DataColumn, type ViewTab } from '../shared';
import { IncidentEditorDialog, type IncidentEditorTarget } from './IncidentEditorDialog';
import { INCIDENT_STATUS_LABELS, INCIDENT_STATUS_TONES, formatStamp } from './statusPageModel';

const STATE_TABS: readonly (ViewTab & { id: StatusIncidentListState })[] = [
  { id: 'draft', label: 'Drafts' },
  { id: 'active', label: 'Active' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'resolved', label: 'Resolved' },
  { id: 'retracted', label: 'Retracted' },
];

const COLUMNS: readonly DataColumn<StatusIncidentRow>[] = [
  {
    id: 'title',
    label: 'Title',
    wrap: true,
    render: row => (
      <Typography level="body-sm" sx={{ color: 'admin.ink', fontWeight: 500 }}>
        {row.title}
      </Typography>
    ),
  },
  { id: 'kind', label: 'Kind', width: '7rem', render: row => <StatusChip tone="neutral" label={row.kind} /> },
  {
    id: 'status',
    label: 'Status',
    width: '9rem',
    render: row => (
      <StatusChip tone={INCIDENT_STATUS_TONES[row.status]} label={INCIDENT_STATUS_LABELS[row.status]} dot />
    ),
  },
  {
    id: 'origin',
    label: 'Origin',
    width: '8rem',
    render: row => (
      <StatusChip
        tone="neutral"
        label={row.source === 'auto_draft' ? 'Auto draft' : row.classification === 'security' ? 'Security' : 'Manual'}
      />
    ),
  },
  { id: 'started', label: 'Started', width: '13.5rem', render: row => formatStamp(row.startedAt) },
  { id: 'updated', label: 'Updated', width: '13.5rem', render: row => formatStamp(row.updatedAt) },
];

export function IncidentsView({
  openId,
  creating,
  onOpen,
  onCloseCreate,
}: {
  openId: string | undefined;
  creating: 'incident' | 'maintenance' | null;
  onOpen: (id: string | undefined) => void;
  onCloseCreate: () => void;
}) {
  const [state, setState] = useState<StatusIncidentListState>('active');
  const query = useStatusIncidents(state);
  const target: IncidentEditorTarget | null = creating
    ? { kind: 'new', incidentKind: creating }
    : openId
      ? { kind: 'existing', id: openId }
      : null;

  return (
    <>
      <ViewTabs
        views={STATE_TABS}
        activeId={state}
        onSelect={id => setState(id as StatusIncidentListState)}
        aria-label="Incident states"
        data-testid="status-incident-states"
      />
      <DataTable
        label="Incidents"
        testId="status-incidents-table"
        rows={query.data ?? []}
        columns={COLUMNS}
        getRowId={row => row.publicId}
        rowTestId={row => `status-incident-row-${row.publicId}`}
        loading={query.isLoading}
        error={query.isError ? 'Could not load the incidents.' : undefined}
        onRetry={() => void query.refetch()}
        empty={<Typography level="body-sm">Nothing in this state.</Typography>}
        onRowActivate={row => onOpen(row.publicId)}
        pagination={false}
        minWidth="52rem"
      />
      {target && (
        <IncidentEditorDialog
          target={target}
          onClose={() => {
            onCloseCreate();
            onOpen(undefined);
          }}
          onOpen={id => {
            onCloseCreate();
            onOpen(id);
          }}
        />
      )}
    </>
  );
}
