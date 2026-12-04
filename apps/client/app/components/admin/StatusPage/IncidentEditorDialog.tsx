import { useState } from 'react';
import { Button, FormControl, FormLabel, Input, Option, Select, Stack, Typography } from '@mui/joy';
import { toast } from 'sonner';
import {
  INCIDENT_CLASSIFICATIONS,
  OVERALL_IMPACTS,
  type IncidentClassification,
  type IncidentKind,
  type OverallImpact,
} from '@bike4mind/common/status';
import {
  classifyStatusWriteError,
  useStatusComponents,
  useStatusIncident,
  useStatusWrite,
  type StatusIncidentDetail,
  type StatusIncidentRow,
} from '@client/app/hooks/data/adminStatusPage';
import { AdminDialog, ErrorState, LoadingState, StatusChip } from '../shared';
import {
  AffectedComponentsField,
  toAffectedComponents,
  toComponentPayload,
  type AffectedComponents,
} from './AffectedComponentsField';
import { IncidentPanel, RetractControl } from './IncidentPanel';
import { PublicTextEditor, usePublicTextCheck } from './PublicTextEditor';
import { announceWrite } from './announceWrite';
import {
  INCIDENT_STATUS_LABELS,
  INCIDENT_STATUS_TONES,
  SECURITY_INCIDENT_REASON,
  fromLocalInput,
  toLocalInput,
  useStatusPermissions,
} from './statusPageModel';

const IMPACT_LABELS: Record<OverallImpact, string> = {
  none: 'No impact',
  minor: 'Minor',
  major: 'Major',
  critical: 'Critical',
};
const OPEN_STATUSES = ['investigating', 'identified', 'monitoring'] as const;

/** The editable draft: a new incident or maintenance, or a stored draft that is not public yet. */
function DraftForm({
  kind,
  detail,
  onContinue,
  onStale,
}: {
  kind: IncidentKind;
  detail?: StatusIncidentDetail;
  /** Once a new draft is saved or published, moves the dialog onto the stored copy. */
  onContinue: (id: string) => void;
  onStale: () => void;
}) {
  const { canManage, isFull } = useStatusPermissions();
  const write = useStatusWrite();
  const components = useStatusComponents();
  const maintenance = kind === 'maintenance';
  const stored = detail?.incident;
  const [fresh, setFresh] = useState<StatusIncidentRow | null>(null);
  const incident = fresh && stored && fresh.version > stored.version ? fresh : stored;
  const [baseVersion, setBaseVersion] = useState(stored?.version);
  // A draft this form created whose publish did not go through: a retry updates it, never creates another.
  const [createdId, setCreatedId] = useState<string | null>(null);

  const [title, setTitle] = useState(incident?.title ?? '');
  const [body, setBody] = useState(incident?.updates?.[0]?.body ?? '');
  const [classification, setClassification] = useState<IncidentClassification>(incident?.classification ?? 'standard');
  const [status, setStatus] = useState<(typeof OPEN_STATUSES)[number]>(
    incident && (OPEN_STATUSES as readonly string[]).includes(incident.status)
      ? (incident.status as (typeof OPEN_STATUSES)[number])
      : 'investigating'
  );
  const [impact, setImpact] = useState<OverallImpact>(incident?.impact ?? (maintenance ? 'none' : 'minor'));
  const [affected, setAffected] = useState<AffectedComponents>(() => toAffectedComponents(detail?.components));
  const [start, setStart] = useState(
    incident?.scheduledStartAt ? toLocalInput(new Date(incident.scheduledStartAt)) : ''
  );
  const [end, setEnd] = useState(incident?.scheduledEndAt ? toLocalInput(new Date(incident.scheduledEndAt)) : '');

  const [plannedStart, setPlannedStart] = useState(incident?.plannedMessages?.start ?? '');
  const [plannedEnd, setPlannedEnd] = useState(incident?.plannedMessages?.end ?? '');

  const titleCheck = usePublicTextCheck('title', title, classification);
  const bodyCheck = usePublicTextCheck('updateBody', body, classification);
  const plannedStartCheck = usePublicTextCheck('updateBody', plannedStart, classification, { optional: true });
  const plannedEndCheck = usePublicTextCheck('updateBody', plannedEnd, classification, { optional: true });
  const checks = maintenance ? [titleCheck, bodyCheck, plannedStartCheck, plannedEndCheck] : [titleCheck, bodyCheck];
  const acknowledgedWarnings = [...new Set(checks.flatMap(check => check.acknowledged))];

  const loweringSecurity = incident?.classification === 'security';
  const securityBlocked = classification === 'security' && !isFull;
  const scheduleBlocked = (() => {
    if (!maintenance) return null;
    const startIso = fromLocalInput(start);
    const endIso = fromLocalInput(end);
    if (!startIso || !endIso) return 'Set when the maintenance starts and ends.';
    return Date.parse(endIso) <= Date.parse(startIso) ? 'Maintenance must end after it starts.' : null;
  })();
  const clearsPlanned =
    maintenance &&
    ((incident?.plannedMessages?.start && plannedStart.trim() === '') ||
      (incident?.plannedMessages?.end && plannedEnd.trim() === ''));
  const plannedBlocked = clearsPlanned ? 'A stored planned message can be replaced but not removed here.' : null;
  const saveBlocked = checks.find(check => check.blockedReason)?.blockedReason ?? scheduleBlocked ?? plannedBlocked;
  const publishBlocked = saveBlocked ?? (securityBlocked ? SECURITY_INCIDENT_REASON : null);

  const payload = () => ({
    title,
    body,
    classification,
    ...(maintenance ? {} : { status, impact }),
    components: toComponentPayload(affected),
    ...(maintenance
      ? {
          scheduledStartAt: fromLocalInput(start),
          scheduledEndAt: fromLocalInput(end),
          ...(plannedStart.trim() || plannedEnd.trim()
            ? {
                plannedMessages: {
                  ...(plannedStart.trim() ? { start: plannedStart } : {}),
                  ...(plannedEnd.trim() ? { end: plannedEnd } : {}),
                },
              }
            : {}),
        }
      : {}),
    acknowledgedWarnings,
  });

  const adopt = (doc: StatusIncidentRow) => {
    const slugByKey = new Map((components.data ?? []).map(component => [component.key, component.publicSlug]));
    setFresh(doc);
    setBaseVersion(doc.version);
    setTitle(doc.title);
    setBody(doc.updates?.[0]?.body ?? '');
    setClassification(doc.classification);
    if ((OPEN_STATUSES as readonly string[]).includes(doc.status))
      setStatus(doc.status as (typeof OPEN_STATUSES)[number]);
    setImpact(doc.impact);
    if (components.data) {
      setAffected(
        toAffectedComponents(
          doc.components.map(component => ({ ...component, slug: slugByKey.get(component.componentKey) }))
        )
      );
    }
    setStart(doc.scheduledStartAt ? toLocalInput(new Date(doc.scheduledStartAt)) : '');
    setEnd(doc.scheduledEndAt ? toLocalInput(new Date(doc.scheduledEndAt)) : '');
    setPlannedStart(doc.plannedMessages?.start ?? '');
    setPlannedEnd(doc.plannedMessages?.end ?? '');
  };

  const handleFailure = (error: unknown) => {
    const failure = classifyStatusWriteError(error);
    if (failure.kind === 'cancelled') return;
    if (failure.kind === 'stale') {
      if (failure.current) adopt(failure.current);
      onStale();
      toast.error(
        'This draft changed since you opened it. Your form now shows the latest saved version, review it and try again.'
      );
      return;
    }
    if (failure.kind === 'text_warnings') {
      (failure.field === 'title' ? titleCheck : bodyCheck).addServerWarnings(failure.warnings);
    }
    toast.error(failure.message);
  };

  const save = async (publish: boolean) => {
    try {
      const storedId = incident?.publicId ?? createdId;
      const saved = storedId
        ? (
            await write.mutateAsync({
              method: 'PATCH',
              path: `/incidents/${storedId}`,
              body: { version: baseVersion, ...payload() },
            })
          ).incident
        : (await write.mutateAsync({ method: 'POST', path: '/incidents', body: { kind, ...payload() } })).incident;
      if (!saved) return;
      setBaseVersion(saved.version);
      if (!incident) setCreatedId(saved.publicId);
      if (!publish) {
        toast.success('Draft saved');
        if (!incident) onContinue(saved.publicId);
        return;
      }
      const response = await write.mutateAsync({
        method: 'POST',
        path: `/incidents/${saved.publicId}/publish`,
        body: { version: saved.version, acknowledgedWarnings },
      });
      announceWrite(response, maintenance ? 'Maintenance published' : 'Incident published');
      if (!incident) onContinue(saved.publicId);
    } catch (error) {
      handleFailure(error);
    }
  };

  const readOnly = !canManage;

  return (
    <Stack gap={1.5} data-testid="status-incident-form">
      <PublicTextEditor
        label="Title"
        value={title}
        onChange={setTitle}
        check={titleCheck}
        disabled={readOnly}
        preview
        data-testid="status-incident-title"
      />
      <Stack direction="row" gap={1.5} flexWrap="wrap">
        <FormControl sx={{ flex: '1 1 160px' }}>
          <FormLabel>Classification</FormLabel>
          <Select
            value={classification}
            disabled={readOnly}
            onChange={(_, next) => next && setClassification(next)}
            slotProps={{ button: { 'data-testid': 'status-incident-classification' } }}
          >
            {INCIDENT_CLASSIFICATIONS.map(option => (
              <Option
                key={option}
                value={option}
                disabled={option === 'standard' && loweringSecurity && !isFull}
                data-testid={`status-classification-${option}`}
              >
                {option === 'standard' ? 'Standard' : 'Security'}
              </Option>
            ))}
          </Select>
        </FormControl>
        {!maintenance && (
          <FormControl sx={{ flex: '1 1 160px' }}>
            <FormLabel>Status</FormLabel>
            <Select
              value={status}
              disabled={readOnly}
              onChange={(_, next) => next && setStatus(next)}
              slotProps={{ button: { 'data-testid': 'status-incident-status' } }}
            >
              {OPEN_STATUSES.map(option => (
                <Option key={option} value={option}>
                  {INCIDENT_STATUS_LABELS[option]}
                </Option>
              ))}
            </Select>
          </FormControl>
        )}
        {!maintenance && (
          <FormControl sx={{ flex: '1 1 160px' }}>
            <FormLabel>Impact</FormLabel>
            <Select
              value={impact}
              disabled={readOnly}
              onChange={(_, next) => next && setImpact(next)}
              slotProps={{ button: { 'data-testid': 'status-incident-impact' } }}
            >
              {OVERALL_IMPACTS.map(option => (
                <Option key={option} value={option}>
                  {IMPACT_LABELS[option]}
                </Option>
              ))}
            </Select>
          </FormControl>
        )}
      </Stack>
      {maintenance && (
        <Stack direction="row" gap={1.5} flexWrap="wrap">
          <FormControl sx={{ flex: '1 1 200px' }}>
            <FormLabel>Starts</FormLabel>
            <Input
              type="datetime-local"
              value={start}
              disabled={readOnly}
              onChange={event => setStart(event.target.value)}
              slotProps={{ input: { 'data-testid': 'status-maintenance-start' } }}
            />
          </FormControl>
          <FormControl sx={{ flex: '1 1 200px' }}>
            <FormLabel>Ends</FormLabel>
            <Input
              type="datetime-local"
              value={end}
              disabled={readOnly}
              onChange={event => setEnd(event.target.value)}
              slotProps={{ input: { 'data-testid': 'status-maintenance-end' } }}
            />
          </FormControl>
        </Stack>
      )}
      <AffectedComponentsField
        value={affected}
        onChange={setAffected}
        defaultImpact={maintenance ? 'degraded' : 'partial_outage'}
        disabled={readOnly}
      />
      <PublicTextEditor
        label={incident ? 'First update' : 'Update'}
        value={body}
        onChange={setBody}
        check={bodyCheck}
        multiline
        kind={kind}
        classification={classification}
        disabled={readOnly}
        preview
        templateStatuses={maintenance ? ['scheduled'] : OPEN_STATUSES}
        data-testid="status-incident-body"
      />
      {maintenance && (
        <>
          <PublicTextEditor
            label="Message when it starts (optional)"
            value={plannedStart}
            onChange={setPlannedStart}
            check={plannedStartCheck}
            multiline
            rows={2}
            disabled={readOnly}
            data-testid="status-planned-start"
          />
          <PublicTextEditor
            label="Message when it ends (optional)"
            value={plannedEnd}
            onChange={setPlannedEnd}
            check={plannedEndCheck}
            multiline
            rows={2}
            disabled={readOnly}
            data-testid="status-planned-end"
          />
        </>
      )}
      {canManage && (
        <>
          {(publishBlocked ?? saveBlocked) && (
            <Typography level="body-xs" data-testid="status-incident-hint" sx={{ color: 'admin.inkMuted' }}>
              {publishBlocked ?? saveBlocked}
            </Typography>
          )}
          <Stack direction="row" gap={1} justifyContent="flex-end">
            <Button
              variant="outlined"
              loading={write.isPending}
              disabled={saveBlocked !== null}
              onClick={() => void save(false)}
              data-testid="status-incident-save-btn"
            >
              Save draft
            </Button>
            <Button
              loading={write.isPending}
              disabled={publishBlocked !== null}
              onClick={() => void save(true)}
              data-testid="status-incident-publish-btn"
            >
              {maintenance ? 'Publish maintenance' : 'Publish incident'}
            </Button>
          </Stack>
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            A draft is never public. Publishing makes the update public as soon as it is saved.
          </Typography>
          {incident && <RetractControl incident={incident} onStale={onStale} />}
        </>
      )}
    </Stack>
  );
}

export type IncidentEditorTarget = { kind: 'new'; incidentKind: IncidentKind } | { kind: 'existing'; id: string };

export function IncidentEditorDialog({
  target,
  onClose,
  onOpen,
}: {
  target: IncidentEditorTarget;
  onClose: () => void;
  /** Called with the id of a draft saved from the new-incident form, so the dialog continues on that draft. */
  onOpen: (id: string) => void;
}) {
  const query = useStatusIncident(target.kind === 'existing' ? target.id : undefined);
  const incident = query.data?.incident;
  const title =
    target.kind === 'new'
      ? target.incidentKind === 'maintenance'
        ? 'Schedule maintenance'
        : 'New incident'
      : (incident?.title ?? 'Incident');

  return (
    <AdminDialog open onClose={onClose} title={title} width={760} anchorTop data-testid="status-incident-editor">
      {target.kind === 'new' && <DraftForm kind={target.incidentKind} onContinue={onOpen} onStale={() => undefined} />}
      {target.kind === 'existing' && query.isLoading && <LoadingState label="Loading incident" />}
      {target.kind === 'existing' && query.isError && (
        <ErrorState message="Could not load the incident." onRetry={() => void query.refetch()} />
      )}
      {incident && query.data && (
        <Stack gap={2}>
          <Stack direction="row" gap={1} flexWrap="wrap" alignItems="center">
            <StatusChip
              tone={INCIDENT_STATUS_TONES[incident.status]}
              label={INCIDENT_STATUS_LABELS[incident.status]}
              dot
            />
            {!incident.published && !incident.retracted && <StatusChip tone="info" label="Draft" />}
            {incident.retracted && <StatusChip tone="neutral" label="Retracted" />}
            {incident.classification === 'security' && <StatusChip tone="neutral" label="Security" />}
            {incident.source === 'auto_draft' && <StatusChip tone="neutral" label="Auto draft" />}
          </Stack>
          {!incident.published && !incident.retracted ? (
            <DraftForm
              key={incident.publicId}
              kind={incident.kind}
              detail={query.data}
              onContinue={() => undefined}
              onStale={() => void query.refetch()}
            />
          ) : (
            <IncidentPanel
              incident={incident}
              components={query.data.components}
              onStale={() => void query.refetch()}
            />
          )}
        </Stack>
      )}
    </AdminDialog>
  );
}
