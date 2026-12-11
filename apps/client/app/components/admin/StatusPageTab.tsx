import { useState } from 'react';
import { Alert, Button, DialogContent, ListDivider, MenuItem, Stack, Tooltip, Typography } from '@mui/joy';
import { isFullAdmin } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import {
  INCIDENT_LIST_STATES,
  usePublishStatusNow,
  useRunStatusChecks,
  runChecksNotice,
  runChecksRefusal,
  useStatusComponents,
  useStatusIncident,
  useStatusIncidents,
  useStatusOverview,
  type IncidentListState,
  type PublishOutcome,
  type StatusComponentRow,
  type StatusIncident,
} from '@client/app/hooks/data/statusPage';
import { getErrorMessage } from '@client/app/utils/error';
import { isStepUpCancelled } from '@client/app/utils/stepUpInterceptor';
import {
  AdminDialog,
  AdminDialogFooter,
  AdminPageHeader,
  AdminPermissionAction,
  DataTable,
  Dash,
  EmptyState,
  RowActionsMenu,
  SectionCard,
  SegmentedControl,
  StatStrip,
  StatTile,
  StatusChip,
  ViewTabs,
  formatUtc,
  relativeTime,
  useMissingAdminPermission,
  type DataColumn,
} from './shared';
import { ADMIN_REGION_GAP } from './shared/adminStyles';
import { ComponentOverrideDialog, type ComponentDialogMode } from './StatusPage/ComponentDialogs';
import { DatabaseView } from './StatusPage/DatabaseView';
import { EcosystemView } from './StatusPage/EcosystemView';
import { OpsSignalsView } from './StatusPage/OpsSignalsView';
import { CreateIncidentDialog, IncidentActionDialog, type IncidentDialogMode } from './StatusPage/IncidentDialogs';
import {
  DISPLAY_STATE_LABELS,
  DISPLAY_STATE_TONES,
  IMPACT_LABELS,
  IMPACT_TONES,
  INCIDENT_STATUS_LABELS,
  incidentLifecycle,
  incidentStateChip,
  probedState,
  probeIssue,
  type IncidentLifecycle,
} from './StatusPage/statusPageLabels';

const muted = { color: 'admin.inkMuted' } as const;

const VIEW_LABELS: Record<IncidentListState, string> = {
  active: 'Active',
  draft: 'Drafts',
  scheduled: 'Scheduled',
  resolved: 'Resolved',
  retracted: 'Retracted',
  all: 'All',
};

const EMPTY_TITLES: Record<IncidentListState, string> = {
  active: 'No active incidents',
  draft: 'No draft incidents',
  scheduled: 'No scheduled incidents',
  resolved: 'No resolved incidents',
  retracted: 'No retracted incidents',
  all: 'No incidents yet',
};

const ACTIONS_BY_LIFECYCLE: Record<IncidentLifecycle, readonly IncidentDialogMode[]> = {
  draft: ['publish', 'note', 'retract'],
  open: ['update', 'resolve', 'note', 'retract'],
  closed: ['reopen', 'note', 'retract'],
  retracted: [],
};

const ACTION_LABELS: Record<IncidentDialogMode, string> = {
  publish: 'Publish',
  update: 'Post update',
  resolve: 'Resolve',
  reopen: 'Reopen',
  note: 'Add internal note',
  retract: 'Retract',
};

const Time = ({ iso, now }: { iso: string | null | undefined; now: number }) => {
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

/** The notice a write that should have republished leaves when the publish did not run. */
const publishNotice = (outcome: PublishOutcome, done: string): string =>
  outcome.published === false
    ? `${done} Saved, but the public page did not update (${outcome.error === 'busy' ? 'another publish was running' : 'the publish failed'}). Use Publish now.`
    : done;

type TabView = 'page' | 'ops' | 'ecosystem' | 'database';

const TAB_VIEWS = [
  { value: 'page', label: 'Incidents and components' },
  { value: 'ops', label: 'Ops signals' },
  { value: 'ecosystem', label: 'Ecosystem' },
] as const;

// Mirrors the database route: it needs settings:manage on top of reading the status page.
const TAB_VIEWS_WITH_DATABASE = [...TAB_VIEWS, { value: 'database', label: 'Database' }] as const;

type IncidentDialogState = { publicId: string; mode: IncidentDialogMode };
type ComponentDialogState = { slug: string; mode: ComponentDialogMode };

/** Run the public status page: incidents from draft to resolution, and component overrides. */
export default function StatusPageTab() {
  const { currentUser } = useUser();
  const fullAdmin = isFullAdmin(currentUser);
  const manageMissing = useMissingAdminPermission('status:manage');
  const databaseMissing = useMissingAdminPermission('settings:manage');
  const [tabView, setTabView] = useState<TabView>('page');
  const [view, setView] = useState<IncidentListState>('active');
  const overview = useStatusOverview();
  const incidents = useStatusIncidents(view);
  const components = useStatusComponents();
  const publishNow = usePublishStatusNow();
  const runChecks = useRunStatusChecks();
  const [detailId, setDetailId] = useState<string | null>(null);
  const detail = useStatusIncident(detailId);
  const [creating, setCreating] = useState(false);
  const [incidentDialog, setIncidentDialog] = useState<IncidentDialogState | null>(null);
  const [componentDialog, setComponentDialog] = useState<ComponentDialogState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mountedAt] = useState(() => Date.now());
  const now = overview.dataUpdatedAt || mountedAt;

  const incidentRows = incidents.data?.incidents ?? [];
  const componentRows = (components.data?.components ?? []).filter(component => !component.retiredAt);

  // The freshest copy of an incident: the loaded detail first, so a 409 refetch reaches an open dialog.
  const findIncident = (publicId: string): StatusIncident | undefined =>
    detail.data?.incident.publicId === publicId
      ? detail.data.incident
      : incidentRows.find(row => row.publicId === publicId);
  const dialogIncident = incidentDialog ? findIncident(incidentDialog.publicId) : undefined;
  const dialogComponent = componentDialog
    ? componentRows.find(component => component.publicSlug === componentDialog.slug)
    : undefined;

  const openIncidentAction = (publicId: string, mode: IncidentDialogMode) => {
    setNotice(null);
    setIncidentDialog({ publicId, mode });
  };

  const runPublishNow = async () => {
    setNotice(null);
    try {
      const result = await publishNow.mutateAsync();
      setNotice(
        result.published
          ? 'Public page published.'
          : `The public page did not update (${result.error === 'busy' ? 'another publish was running' : 'the publish failed'}).`
      );
    } catch (error) {
      if (!isStepUpCancelled(error)) setNotice(getErrorMessage(error));
    }
  };

  const runChecksNow = async () => {
    setNotice(null);
    try {
      setNotice(runChecksNotice(await runChecks.mutateAsync()));
    } catch (error) {
      if (!isStepUpCancelled(error)) setNotice(runChecksRefusal(error) ?? getErrorMessage(error));
    }
  };

  const incidentMenu = (incident: StatusIncident, testPrefix: string) => {
    const modes = ACTIONS_BY_LIFECYCLE[incidentLifecycle(incident)];
    if (modes.length === 0) return null;
    return (
      <RowActionsMenu
        testId={`${testPrefix}-${incident.publicId}`}
        ariaLabel={`Actions for ${incident.title}`}
        disabled={!!manageMissing}
        stopRowClick
      >
        {modes.map(mode => [
          mode === 'retract' ? <ListDivider key="divider" /> : null,
          <MenuItem
            key={mode}
            disabled={mode === 'retract' && !fullAdmin}
            onClick={() => openIncidentAction(incident.publicId, mode)}
            data-testid={`status-incident-${mode}-${incident.publicId}`}
          >
            {ACTION_LABELS[mode]}
            {mode === 'retract' && !fullAdmin ? ' (full admins only)' : ''}
          </MenuItem>,
        ])}
      </RowActionsMenu>
    );
  };

  const incidentColumns: readonly DataColumn<StatusIncident>[] = [
    {
      id: 'title',
      label: 'Incident',
      render: row => (
        <Stack gap={0.25} sx={{ minWidth: 0 }}>
          <Typography level="body-sm" noWrap sx={{ color: 'admin.ink' }} title={row.title}>
            {row.title}
          </Typography>
          <Typography level="body-xs" sx={muted}>
            {row.kind === 'maintenance' ? 'Maintenance' : 'Incident'}
            {row.classification === 'security' ? ' - Security' : ''}
            {row.source === 'auto_draft' ? ' - Auto draft' : ''}
          </Typography>
        </Stack>
      ),
    },
    {
      id: 'state',
      label: 'Status',
      render: row => {
        const chip = incidentStateChip(row);
        return <StatusChip tone={chip.tone} label={chip.label} data-testid={`status-incident-state-${row.publicId}`} />;
      },
      width: '9rem',
    },
    {
      id: 'impact',
      label: 'Impact',
      render: row => <StatusChip tone={IMPACT_TONES[row.impact]} label={IMPACT_LABELS[row.impact]} />,
      width: '7rem',
    },
    {
      id: 'startedAt',
      label: 'Started',
      render: row => <Time iso={row.startedAt} now={now} />,
      sortValue: row => row.startedAt,
      width: '8rem',
    },
  ];

  const componentColumns: readonly DataColumn<StatusComponentRow>[] = [
    {
      id: 'name',
      label: 'Component',
      render: row => (
        <Stack gap={0.25} sx={{ minWidth: 0 }}>
          <Typography level="body-sm" noWrap sx={{ color: 'admin.ink' }} title={row.name}>
            {row.name}
          </Typography>
          <Typography level="body-xs" sx={muted} fontFamily="code">
            {row.publicSlug}
          </Typography>
        </Stack>
      ),
    },
    {
      id: 'probed',
      label: 'Probes',
      render: row => {
        const state = probedState(row);
        if (!state) return <Dash />;
        const chip = <StatusChip tone={DISPLAY_STATE_TONES[state]} label={DISPLAY_STATE_LABELS[state]} />;
        const issue = probeIssue(row);
        return issue ? (
          <Tooltip title={issue}>
            <span tabIndex={0} data-testid={`status-component-probes-${row.publicSlug}`}>
              {chip}
            </span>
          </Tooltip>
        ) : (
          chip
        );
      },
      width: '9rem',
    },
    {
      id: 'override',
      label: 'Override',
      render: row => {
        const active = row.overrides[0];
        if (!active) return <Dash />;
        const label =
          active.kind === 'pin' && active.state ? `Pinned: ${DISPLAY_STATE_LABELS[active.state]}` : 'Suppressed';
        return (
          <Tooltip title={`Until ${formatUtc(new Date(active.to))}. ${active.reason}`}>
            <span tabIndex={0}>
              <StatusChip tone="info" label={label} data-testid={`status-component-override-${row.publicSlug}`} />
            </span>
          </Tooltip>
        );
      },
      width: '11rem',
    },
    {
      id: 'visibility',
      label: 'Visibility',
      render: row => <Typography level="body-sm">{row.visibility === 'public' ? 'Public' : 'Not public'}</Typography>,
      width: '7rem',
    },
  ];

  const detailIncident = detail.data?.incident;

  return (
    <Stack gap={ADMIN_REGION_GAP} sx={{ minWidth: 0 }} data-testid="admin-status-page-tab">
      <AdminPageHeader
        title="Status page"
        description="Incidents and component states on the public status page."
        actions={
          <Stack direction="row" gap={1} flexWrap="wrap">
            {overview.data?.tickMode === 'manual' && (
              <AdminPermissionAction requirement="status:manage">
                {disabled => (
                  <Button
                    variant="outlined"
                    color="neutral"
                    disabled={disabled || runChecks.isPending}
                    loading={runChecks.isPending}
                    onClick={() => void runChecksNow()}
                    data-testid="status-run-checks-btn"
                  >
                    Run checks now
                  </Button>
                )}
              </AdminPermissionAction>
            )}
            <AdminPermissionAction requirement="status:manage">
              {disabled => (
                <Button
                  variant="outlined"
                  color="neutral"
                  disabled={disabled}
                  loading={publishNow.isPending}
                  onClick={() => void runPublishNow()}
                  data-testid="status-publish-now-btn"
                >
                  Publish now
                </Button>
              )}
            </AdminPermissionAction>
            <AdminPermissionAction requirement="status:manage">
              {disabled => (
                <Button
                  disabled={disabled}
                  onClick={() => {
                    setNotice(null);
                    setCreating(true);
                  }}
                  data-testid="status-new-incident-btn"
                >
                  New incident
                </Button>
              )}
            </AdminPermissionAction>
          </Stack>
        }
      />
      {notice && (
        <Alert color="neutral" data-testid="status-notice">
          {notice}
        </Alert>
      )}
      {overview.data?.published?.error && (
        <Alert color="danger" data-testid="status-publish-error">
          The last publish failed. The public page may be out of date.
        </Alert>
      )}
      <SegmentedControl<TabView>
        options={databaseMissing ? TAB_VIEWS : TAB_VIEWS_WITH_DATABASE}
        value={tabView}
        onChange={setTabView}
        aria-label="Status page view"
        data-testid="status-tab-view"
      />
      {tabView === 'ops' ? (
        <OpsSignalsView />
      ) : tabView === 'ecosystem' ? (
        <EcosystemView />
      ) : tabView === 'database' && !databaseMissing ? (
        <DatabaseView />
      ) : (
        <>
          <StatStrip aria-label="Status page key numbers">
            <StatTile label="Active incidents" value={overview.data ? overview.data.incidents.active : <Dash />} />
            <StatTile
              label="Drafts"
              value={overview.data ? overview.data.incidents.drafts : <Dash />}
              comparison={overview.data ? `${overview.data.incidents.autoDrafts} auto drafts` : undefined}
            />
            <StatTile
              label="Scheduled maintenance"
              value={overview.data ? overview.data.incidents.scheduledMaintenance : <Dash />}
            />
            <StatTile label="Overrides" value={overview.data ? overview.data.overrides.length : <Dash />} />
            <StatTile
              label="Last published"
              value={
                overview.data?.published?.publishedAt ? (
                  relativeTime(new Date(overview.data.published.publishedAt), now)
                ) : (
                  <Dash />
                )
              }
            />
          </StatStrip>
          <SectionCard title="Incidents" body="custom" data-testid="status-incidents-card">
            <Stack gap={0}>
              <Stack sx={{ px: 2, py: 1.5 }}>
                <ViewTabs
                  views={INCIDENT_LIST_STATES.map(id => ({ id, label: VIEW_LABELS[id] }))}
                  activeId={view}
                  onSelect={id => setView(id as IncidentListState)}
                  data-testid="status-incident-views"
                />
              </Stack>
              <DataTable<StatusIncident>
                framed={false}
                rows={incidentRows}
                columns={incidentColumns}
                getRowId={row => row.publicId}
                label="Status page incidents"
                testId="status-incidents-table"
                rowTestId={row => `status-incident-row-${row.publicId}`}
                onRowActivate={row => setDetailId(row.publicId)}
                loading={incidents.isPending}
                error={incidents.error ? "Couldn't load incidents." : undefined}
                onRetry={() => void incidents.refetch()}
                pagination={false}
                minWidth="48rem"
                rowActions={row => incidentMenu(row, 'status-incident-actions')}
                empty={
                  <EmptyState
                    title={EMPTY_TITLES[view]}
                    action={
                      <AdminPermissionAction requirement="status:manage">
                        {disabled => (
                          <Button
                            variant="outlined"
                            color="neutral"
                            disabled={disabled}
                            onClick={() => setCreating(true)}
                            data-testid="status-incidents-empty-btn"
                          >
                            New incident
                          </Button>
                        )}
                      </AdminPermissionAction>
                    }
                  />
                }
              />
            </Stack>
          </SectionCard>
          <SectionCard title="Components" body="custom" data-testid="status-components-card">
            <DataTable<StatusComponentRow>
              framed={false}
              rows={componentRows}
              columns={componentColumns}
              getRowId={row => row.publicSlug}
              label="Status page components"
              testId="status-components-table"
              rowTestId={row => `status-component-row-${row.publicSlug}`}
              loading={components.isPending}
              error={components.error ? "Couldn't load components." : undefined}
              onRetry={() => void components.refetch()}
              pagination={false}
              minWidth="44rem"
              rowActions={row => (
                <RowActionsMenu
                  testId={`status-component-actions-${row.publicSlug}`}
                  ariaLabel={`Actions for ${row.name}`}
                  disabled={!!manageMissing}
                >
                  <MenuItem
                    onClick={() => setComponentDialog({ slug: row.publicSlug, mode: 'pin' })}
                    data-testid={`status-component-pin-${row.publicSlug}`}
                  >
                    Pin state
                  </MenuItem>
                  <MenuItem
                    onClick={() => setComponentDialog({ slug: row.publicSlug, mode: 'suppress' })}
                    data-testid={`status-component-suppress-${row.publicSlug}`}
                  >
                    Suppress automatic state
                  </MenuItem>
                  {row.overrides.length > 0 && (
                    <MenuItem
                      onClick={() => setComponentDialog({ slug: row.publicSlug, mode: 'clear' })}
                      data-testid={`status-component-clear-${row.publicSlug}`}
                    >
                      Clear override
                    </MenuItem>
                  )}
                </RowActionsMenu>
              )}
              empty={
                <EmptyState
                  title="No components yet"
                  description="Components appear once the status checks have run."
                  action={
                    <Button
                      variant="outlined"
                      color="neutral"
                      onClick={() => void components.refetch()}
                      data-testid="status-components-refresh-btn"
                    >
                      Refresh
                    </Button>
                  }
                />
              }
            />
          </SectionCard>
        </>
      )}

      {detailId && (
        <AdminDialog
          open
          onClose={() => setDetailId(null)}
          title={detailIncident?.title ?? 'Incident'}
          width={720}
          data-testid="status-incident-detail"
        >
          <DialogContent sx={{ gap: 2 }}>
            {detail.isPending && <Typography level="body-sm">Loading incident</Typography>}
            {detail.error && (
              <Alert color="danger" data-testid="status-incident-detail-error">
                {getErrorMessage(detail.error)}
              </Alert>
            )}
            {detailIncident && (
              <Stack gap={2}>
                <Stack direction="row" gap={1} flexWrap="wrap">
                  <StatusChip {...incidentStateChip(detailIncident)} />
                  <StatusChip tone={IMPACT_TONES[detailIncident.impact]} label={IMPACT_LABELS[detailIncident.impact]} />
                  {detailIncident.classification === 'security' && <StatusChip tone="neutral" label="Security" />}
                </Stack>
                {(detail.data?.components.length ?? 0) > 0 && (
                  <Typography level="body-sm" sx={muted}>
                    Affects {detail.data?.components.map(c => c.slug ?? c.name ?? c.componentKey).join(', ')}
                  </Typography>
                )}
                <Stack gap={1.5} data-testid="status-incident-updates">
                  <Typography level="title-md">Public updates</Typography>
                  {[...(detailIncident.updates ?? [])].reverse().map(update => (
                    <Stack key={update.updateId} gap={0.5} data-testid={`status-incident-update-${update.updateId}`}>
                      <Typography level="body-xs" sx={muted}>
                        {INCIDENT_STATUS_LABELS[update.status]} - {formatUtc(new Date(update.at))}
                        {update.editedAt ? ' - edited' : ''}
                      </Typography>
                      <Typography level="body-sm" sx={{ whiteSpace: 'pre-wrap' }}>
                        {update.body}
                      </Typography>
                    </Stack>
                  ))}
                </Stack>
                {(detailIncident.internalNotes?.length ?? 0) > 0 && (
                  <Stack gap={1.5} data-testid="status-incident-notes">
                    <Typography level="title-md">Internal notes</Typography>
                    {detailIncident.internalNotes?.map(note => (
                      <Stack key={note.at} gap={0.5}>
                        <Typography level="body-xs" sx={muted}>
                          {formatUtc(new Date(note.at))}
                        </Typography>
                        <Typography level="body-sm" sx={{ whiteSpace: 'pre-wrap' }}>
                          {note.body}
                        </Typography>
                      </Stack>
                    ))}
                  </Stack>
                )}
              </Stack>
            )}
          </DialogContent>
          {detailIncident && ACTIONS_BY_LIFECYCLE[incidentLifecycle(detailIncident)].length > 0 && (
            <AdminDialogFooter>
              {ACTIONS_BY_LIFECYCLE[incidentLifecycle(detailIncident)]
                .filter(mode => mode !== 'retract')
                .map((mode, index) => (
                  <AdminPermissionAction key={mode} requirement="status:manage">
                    {disabled => (
                      <Button
                        variant={index === 0 ? 'solid' : 'outlined'}
                        color={index === 0 ? 'primary' : 'neutral'}
                        disabled={disabled}
                        onClick={() => openIncidentAction(detailIncident.publicId, mode)}
                        data-testid={`status-incident-detail-${mode}-btn`}
                      >
                        {ACTION_LABELS[mode]}
                      </Button>
                    )}
                  </AdminPermissionAction>
                ))}
            </AdminDialogFooter>
          )}
        </AdminDialog>
      )}

      {creating && (
        <CreateIncidentDialog
          components={componentRows}
          onClose={() => setCreating(false)}
          onDone={incident => {
            setCreating(false);
            setView('draft');
            setNotice('Draft saved. Publish it when it is ready.');
            setDetailId(incident.publicId);
          }}
        />
      )}
      {incidentDialog && dialogIncident && (
        <IncidentActionDialog
          incident={dialogIncident}
          mode={incidentDialog.mode}
          onClose={() => setIncidentDialog(null)}
          onDone={(result, done) => {
            setIncidentDialog(null);
            if (incidentDialog.mode === 'retract') setDetailId(null);
            setNotice(publishNotice(result, done));
          }}
        />
      )}
      {componentDialog && dialogComponent && (
        <ComponentOverrideDialog
          component={dialogComponent}
          mode={componentDialog.mode}
          onClose={() => setComponentDialog(null)}
          onDone={(result, done) => {
            setComponentDialog(null);
            setNotice(publishNotice(result, done));
          }}
        />
      )}
    </Stack>
  );
}
