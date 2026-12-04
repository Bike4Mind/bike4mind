import { useState } from 'react';
import { Button, Stack } from '@mui/joy';
import { STATUS_PAGE_READ } from '@bike4mind/common';
import { useStatusComponents, useStatusOverview } from '@client/app/hooks/data/adminStatusPage';
import {
  AdminPageHeader,
  AdminPermissionGate,
  ErrorState,
  StatStrip,
  StatTile,
  ViewTabs,
  type ViewTab,
} from '../shared';
import { ADMIN_REGION_GAP } from '../shared/adminStyles';
import { ComponentsView } from './ComponentsView';
import { IncidentsView } from './IncidentsView';
import { PlainTextPreview } from './PlainTextPreview';
import { StatusLogView } from './StatusLogView';
import { effectiveState, isImpaired, relativeTime, useStatusPermissions } from './statusPageModel';
import { DEFAULT_STATUS_VIEW } from './statusPageSearch';
import { useStatusPageUrlState } from './useStatusPageUrlState';

function Summary() {
  const overview = useStatusOverview();
  const components = useStatusComponents();
  const data = overview.data;
  const impaired = (components.data ?? []).filter(
    component => !component.retiredAt && isImpaired(effectiveState(component))
  ).length;
  const publish = data?.published;
  return (
    <StatStrip aria-label="Status page summary">
      <StatTile label="Active incidents" value={data ? data.incidents.active : '-'} />
      <StatTile label="Impaired components" value={components.data ? impaired : '-'} />
      <StatTile
        label="Probe freshness"
        value={relativeTime(data?.run?.probesAsOf)}
        comparison={data?.run?.trigger ? `${data.run.trigger} run` : undefined}
      />
      <StatTile
        label="Drafts"
        value={data ? data.incidents.drafts : '-'}
        comparison={data ? `${data.incidents.autoDrafts} auto drafted` : undefined}
      />
      <StatTile
        label="Last publish"
        value={publish?.publishedAt ? relativeTime(publish.publishedAt) : 'Not yet'}
        comparison={publish?.error ? `Failed: ${publish.error}` : undefined}
      />
    </StatStrip>
  );
}

function Body() {
  const {
    view: requestedView,
    incidentId,
    componentSlug,
    setView,
    openIncident,
    openComponent,
  } = useStatusPageUrlState();
  const { canManage, canReadAudit } = useStatusPermissions();
  const view = requestedView === 'log' && !canReadAudit ? DEFAULT_STATUS_VIEW : requestedView;
  const [creating, setCreating] = useState<'incident' | 'maintenance' | null>(null);
  const overview = useStatusOverview();

  const views: ViewTab[] = [
    { id: 'components', label: 'Components' },
    { id: 'incidents', label: 'Incidents', count: overview.data?.incidents.active },
    { id: 'preview', label: 'Preview' },
    ...(canReadAudit ? [{ id: 'log', label: 'Log' }] : []),
  ];

  return (
    <Stack gap={ADMIN_REGION_GAP} sx={{ minWidth: 0 }} data-testid="status-page-tab">
      <AdminPageHeader
        title="Status page"
        description={
          canManage
            ? 'Run the public status page: incidents, maintenance, component states and what gets published.'
            : 'Read only. Changing the status page needs the status:manage permission.'
        }
        actions={
          canManage && (
            <>
              <Button
                variant="outlined"
                onClick={() => {
                  setView('incidents');
                  setCreating('maintenance');
                }}
                data-testid="status-new-maintenance-btn"
              >
                Schedule maintenance
              </Button>
              <Button
                onClick={() => {
                  setView('incidents');
                  setCreating('incident');
                }}
                data-testid="status-new-incident-btn"
              >
                New incident
              </Button>
            </>
          )
        }
      />
      {overview.isError ? (
        <ErrorState message="Could not load the status page summary." onRetry={() => void overview.refetch()} />
      ) : (
        <Summary />
      )}
      <ViewTabs
        views={views}
        activeId={view}
        onSelect={id => setView(id as typeof view)}
        aria-label="Status page views"
        data-testid="status-view-tabs"
      />
      {view === 'components' && <ComponentsView openSlug={componentSlug} onOpen={openComponent} />}
      {view === 'incidents' && (
        <IncidentsView
          openId={incidentId}
          creating={creating}
          onOpen={openIncident}
          onCloseCreate={() => setCreating(null)}
        />
      )}
      {view === 'preview' && <PlainTextPreview />}
      {view === 'log' && canReadAudit && <StatusLogView />}
    </Stack>
  );
}

export default function AdminStatusPageTab() {
  return (
    <AdminPermissionGate requirement={STATUS_PAGE_READ}>
      <Body />
    </AdminPermissionGate>
  );
}
