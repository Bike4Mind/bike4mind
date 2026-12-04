import { useState } from 'react';
import { Box, Button, FormControl, FormLabel, Input, Option, Select, Stack, Textarea, Typography } from '@mui/joy';
import { toast } from 'sonner';
import {
  OVERALL_IMPACTS,
  normalizePublicText,
  type IncidentStatus,
  type OverallImpact,
  type TextIssue,
} from '@bike4mind/common/status';
import {
  classifyStatusWriteError,
  useStatusWrite,
  type StatusIncidentDetail,
  type StatusIncidentRow,
  type StatusIncidentUpdate,
  type StatusWriteRequest,
} from '@client/app/hooks/data/adminStatusPage';
import { ActionDialog, StatStrip, StatTile, StatusChip, ViewTabs, type ViewTab } from '../shared';
import { ADMIN_REASON_PRESETS } from '../shared/adminReason';
import {
  AffectedComponentsField,
  toAffectedComponents,
  toComponentPayload,
  type AffectedComponents,
} from './AffectedComponentsField';
import { PublicTextEditor, usePublicTextCheck } from './PublicTextEditor';
import { announceWrite } from './announceWrite';
import {
  CORRECTION_WINDOW_MS,
  FULL_ADMIN_REASON,
  REOPEN_WINDOW_MS,
  durationLabel,
  useNow,
  fromLocalInput,
  INCIDENT_STATUS_LABELS,
  INCIDENT_STATUS_TONES,
  SECURITY_INCIDENT_REASON,
  formatStamp,
  incidentIsOpen,
  useStatusPermissions,
} from './statusPageModel';

type ComposeMode = 'update' | 'resolve' | 'reopen' | 'postmortem' | 'note';

const OPEN_STATUSES = ['investigating', 'identified', 'monitoring'] as const;
const IMPACT_LABELS: Record<OverallImpact, string> = {
  none: 'No impact',
  minor: 'Minor',
  major: 'Major',
  critical: 'Critical',
};

const isClosed = (incident: StatusIncidentRow) => ['resolved', 'completed', 'cancelled'].includes(incident.status);

function Timeline({
  incident,
  correctableId,
  onCorrect,
}: {
  incident: StatusIncidentRow;
  correctableId?: string;
  onCorrect: (updateId: string) => void;
}) {
  const updates = [...(incident.updates ?? [])].reverse();
  return (
    <Stack gap={1.5} data-testid="status-incident-timeline">
      {updates.map(update => (
        <Box key={update.updateId} data-testid={`status-update-${update.updateId}`}>
          <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
            <StatusChip tone={INCIDENT_STATUS_TONES[update.status]} label={INCIDENT_STATUS_LABELS[update.status]} dot />
            <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
              {formatStamp(update.at)}
              {update.editedAt ? ', corrected' : ''}
            </Typography>
            {update.updateId === correctableId && (
              <Button
                size="sm"
                variant="plain"
                onClick={() => onCorrect(update.updateId)}
                data-testid="status-update-correct-btn"
              >
                Correct
              </Button>
            )}
          </Stack>
          <Typography level="body-sm" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', mt: 0.5 }}>
            {update.body}
          </Typography>
        </Box>
      ))}
    </Stack>
  );
}

function CorrectUpdate({
  incident,
  update,
  onDone,
  onStale,
}: {
  incident: StatusIncidentRow;
  update: StatusIncidentUpdate;
  onDone: () => void;
  onStale: () => void;
}) {
  const write = useStatusWrite();
  const [body, setBody] = useState(update.body);
  const check = usePublicTextCheck('updateBody', body, incident.classification);
  const blockedReason =
    normalizePublicText(body) === normalizePublicText(update.body) ? 'Change the text first.' : check.blockedReason;

  const submit = async () => {
    try {
      const response = await write.mutateAsync({
        method: 'PATCH',
        path: `/incidents/${incident.publicId}/updates`,
        body: {
          version: incident.version,
          updateId: update.updateId,
          body,
          acknowledgedWarnings: check.acknowledged,
        },
      });
      announceWrite(response, 'Update corrected');
      onDone();
    } catch (error) {
      const failure = classifyStatusWriteError(error);
      if (failure.kind === 'cancelled') return;
      if (failure.kind === 'stale') onStale();
      if (failure.kind === 'text_warnings') check.addServerWarnings(failure.warnings);
      toast.error(failure.message);
    }
  };

  return (
    <Stack gap={1} data-testid="status-correct-update">
      <PublicTextEditor
        label="Correct the latest update"
        value={body}
        onChange={setBody}
        check={check}
        multiline
        rows={4}
        preview
        data-testid="status-correct-body"
      />
      {blockedReason && (
        <Typography level="body-xs" data-testid="status-correct-hint" sx={{ color: 'admin.inkMuted' }}>
          {blockedReason}
        </Typography>
      )}
      <Stack direction="row" gap={1} justifyContent="flex-end">
        <Button variant="plain" onClick={onDone}>
          Cancel
        </Button>
        <Button
          loading={write.isPending}
          disabled={blockedReason !== null}
          onClick={() => void submit()}
          data-testid="status-correct-submit"
        >
          Save correction
        </Button>
      </Stack>
    </Stack>
  );
}

function Compose({
  incident,
  components,
  onStale,
}: {
  incident: StatusIncidentRow;
  components: StatusIncidentDetail['components'];
  onStale: () => void;
}) {
  const { isFull } = useStatusPermissions();
  const write = useStatusWrite();
  const security = incident.classification === 'security';
  const open = incidentIsOpen(incident);
  const maintenance = incident.kind === 'maintenance';
  const closed = isClosed(incident);
  const now = useNow();
  const resolvedAt = incident.resolvedAt ? Date.parse(incident.resolvedAt) : null;
  const canReopen =
    !maintenance && incident.status === 'resolved' && resolvedAt !== null && now - resolvedAt <= REOPEN_WINDOW_MS;
  const canAct = open || (maintenance && incident.status === 'scheduled');

  const modes: ViewTab[] = [
    ...(canAct
      ? [
          { id: 'update', label: 'Post update' },
          { id: 'resolve', label: maintenance ? 'Close' : 'Resolve' },
        ]
      : []),
    ...(canReopen ? [{ id: 'reopen', label: 'Reopen' }] : []),
    ...(closed ? [{ id: 'postmortem', label: 'Postmortem' }] : []),
    { id: 'note', label: 'Internal note' },
  ];
  const unavailable = [
    !closed && !maintenance ? 'A postmortem can be attached once the incident is resolved.' : null,
    closed && !maintenance && !canReopen ? 'An incident can be reopened for 24 hours after it resolves.' : null,
  ].filter((reason): reason is string => reason !== null);

  const [pickedMode, setMode] = useState<ComposeMode>(modes[0].id as ComposeMode);
  const mode = (modes.some(tab => tab.id === pickedMode) ? pickedMode : modes[0].id) as ComposeMode;
  const [body, setBody] = useState('');
  const [pickedStatus, setPickedStatus] = useState<IncidentStatus | null>(null);
  // An update keeps the incident's current status unless the admin picks another one.
  const currentOpenStatus = (OPEN_STATUSES as readonly string[]).includes(incident.status)
    ? incident.status
    : 'investigating';
  const status: IncidentStatus = maintenance ? 'scheduled' : (pickedStatus ?? currentOpenStatus);
  const [reopenStatus, setReopenStatus] = useState<(typeof OPEN_STATUSES)[number]>('investigating');
  const [impact, setImpact] = useState<OverallImpact | ''>('');
  const [editedAffected, setEditedAffected] = useState<AffectedComponents | null>(null);
  const componentsEdited = editedAffected !== null;
  const affected = editedAffected ?? toAffectedComponents(components);
  const [extendEnd, setExtendEnd] = useState('');
  const [outcome, setOutcome] = useState<'completed' | 'cancelled'>('completed');
  const [url, setUrl] = useState('');
  const [note, setNote] = useState('');

  const publicField = mode === 'postmortem' ? 'postmortemBody' : 'updateBody';
  const bodyCheck = usePublicTextCheck(publicField, body, incident.classification, { optional: mode === 'postmortem' });
  const templateStatuses: readonly string[] =
    mode === 'resolve' ? (maintenance ? ['completed'] : ['resolved']) : maintenance ? ['scheduled'] : OPEN_STATUSES;

  const extendIso = fromLocalInput(extendEnd);
  const publicWrite = mode !== 'note';
  const blockedReason = (() => {
    if (mode === 'note') return note.trim() === '' ? 'Write the note first.' : null;
    if (security && !isFull) return SECURITY_INCIDENT_REASON;
    if (mode === 'postmortem') {
      if (url.trim() === '' && body.trim() === '') return 'Add a link or a body.';
      return body.trim() === '' ? null : bodyCheck.blockedReason;
    }
    if (mode === 'update' && extendEnd !== '') {
      if (!extendIso) return 'Enter a valid new end.';
      if (!incident.scheduledEndAt || Date.parse(extendIso) <= Date.parse(incident.scheduledEndAt)) {
        return 'The new end must be later than the current end.';
      }
    }
    return bodyCheck.blockedReason;
  })();

  const request = (): StatusWriteRequest => {
    const base = `/incidents/${incident.publicId}`;
    const version = incident.version;
    const acknowledgedWarnings = bodyCheck.acknowledged;
    switch (mode) {
      case 'update':
        return {
          method: 'POST',
          path: `${base}/updates`,
          body: {
            version,
            status,
            body,
            ...(!maintenance && impact ? { impact } : {}),
            ...(!maintenance && componentsEdited ? { components: toComponentPayload(affected) } : {}),
            ...(maintenance && extendIso ? { scheduledEndAt: extendIso } : {}),
            acknowledgedWarnings,
          },
        };
      case 'resolve':
        return {
          method: 'POST',
          path: `${base}/resolve`,
          body: { version, body, ...(maintenance ? { outcome } : {}), acknowledgedWarnings },
        };
      case 'reopen':
        return {
          method: 'POST',
          path: `${base}/reopen`,
          body: { version, body, ...(maintenance ? {} : { status: reopenStatus }), acknowledgedWarnings },
        };
      case 'postmortem':
        return {
          method: 'POST',
          path: `${base}/postmortem`,
          body: {
            version,
            ...(url.trim() ? { url: url.trim() } : {}),
            ...(body.trim() ? { body } : {}),
            acknowledgedWarnings,
          },
        };
      default:
        return { method: 'POST', path: `${base}/notes`, body: { body: note.trim() } };
    }
  };

  const submit = async () => {
    try {
      const response = await write.mutateAsync(request());
      if (mode === 'note') toast.success('Note added');
      else announceWrite(response, 'Saved');
      setBody('');
      setNote('');
      setUrl('');
      setExtendEnd('');
      setImpact('');
      setEditedAffected(null);
      setPickedStatus(null);
    } catch (error) {
      const failure = classifyStatusWriteError(error);
      if (failure.kind === 'cancelled') return;
      if (failure.kind === 'stale') {
        onStale();
        toast.error('This incident changed since you opened it. The latest version is loaded, review and try again.');
      } else if (failure.kind === 'text_warnings') {
        bodyCheck.addServerWarnings(failure.warnings as TextIssue[]);
        toast.error(failure.message);
      } else toast.error(failure.message);
    }
  };

  const submitLabel = {
    update: 'Post update',
    resolve: maintenance ? 'Close maintenance' : 'Resolve incident',
    reopen: 'Reopen',
    postmortem: 'Attach postmortem',
    note: 'Add note',
  }[mode];

  return (
    <Stack gap={1.5} data-testid="status-incident-compose">
      <ViewTabs
        views={modes}
        activeId={mode}
        onSelect={id => {
          setMode(id as ComposeMode);
          setBody('');
        }}
        aria-label="Incident actions"
        data-testid="status-compose-tabs"
      />
      {unavailable.map(reason => (
        <Typography
          key={reason}
          level="body-xs"
          data-testid="status-compose-unavailable"
          sx={{ color: 'admin.inkMuted' }}
        >
          {reason}
        </Typography>
      ))}
      {mode === 'note' ? (
        <FormControl>
          <FormLabel>Internal note</FormLabel>
          <Textarea
            minRows={3}
            value={note}
            onChange={event => setNote(event.target.value)}
            slotProps={{ textarea: { 'data-testid': 'status-note-input' } }}
          />
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            Notes are never public.
          </Typography>
        </FormControl>
      ) : (
        <>
          {mode === 'update' && (
            <Stack direction="row" gap={1.5} flexWrap="wrap">
              {!maintenance && (
                <>
                  <FormControl sx={{ flex: '1 1 180px' }}>
                    <FormLabel>Status</FormLabel>
                    <Select
                      value={status}
                      onChange={(_, next) => next && setPickedStatus(next)}
                      slotProps={{ button: { 'data-testid': 'status-update-status' } }}
                    >
                      {OPEN_STATUSES.map(option => (
                        <Option key={option} value={option}>
                          {INCIDENT_STATUS_LABELS[option]}
                        </Option>
                      ))}
                    </Select>
                  </FormControl>
                  <FormControl sx={{ flex: '1 1 180px' }}>
                    <FormLabel>Impact</FormLabel>
                    <Select
                      value={impact}
                      placeholder={
                        componentsEdited
                          ? 'Worked out from the components'
                          : `Keep ${IMPACT_LABELS[incident.impact].toLowerCase()}`
                      }
                      onChange={(_, next) => setImpact(next ?? '')}
                      slotProps={{ button: { 'data-testid': 'status-update-impact' } }}
                    >
                      {OVERALL_IMPACTS.map(option => (
                        <Option key={option} value={option}>
                          {IMPACT_LABELS[option]}
                        </Option>
                      ))}
                    </Select>
                  </FormControl>
                </>
              )}
              {maintenance && (
                <FormControl sx={{ flex: '1 1 220px' }}>
                  <FormLabel>Extend the end (optional)</FormLabel>
                  <Input
                    type="datetime-local"
                    value={extendEnd}
                    onChange={event => setExtendEnd(event.target.value)}
                    slotProps={{ input: { 'data-testid': 'status-update-extend-end' } }}
                  />
                </FormControl>
              )}
            </Stack>
          )}
          {mode === 'update' && !maintenance && (
            <AffectedComponentsField value={affected} onChange={setEditedAffected} defaultImpact="partial_outage" />
          )}
          {mode === 'reopen' && !maintenance && (
            <FormControl>
              <FormLabel>Reopen as</FormLabel>
              <Select value={reopenStatus} onChange={(_, next) => next && setReopenStatus(next)}>
                {OPEN_STATUSES.map(option => (
                  <Option key={option} value={option}>
                    {INCIDENT_STATUS_LABELS[option]}
                  </Option>
                ))}
              </Select>
            </FormControl>
          )}
          {mode === 'resolve' && maintenance && (
            <FormControl>
              <FormLabel>Outcome</FormLabel>
              <Select value={outcome} onChange={(_, next) => next && setOutcome(next)}>
                <Option value="completed">Completed</Option>
                <Option value="cancelled">Cancelled</Option>
              </Select>
            </FormControl>
          )}
          {mode === 'postmortem' && (
            <FormControl>
              <FormLabel>Postmortem link</FormLabel>
              <Input
                value={url}
                onChange={event => setUrl(event.target.value)}
                placeholder="https://"
                slotProps={{ input: { 'data-testid': 'status-postmortem-url' } }}
              />
            </FormControl>
          )}
          <PublicTextEditor
            label={mode === 'postmortem' ? 'Postmortem text' : 'Update'}
            value={body}
            onChange={setBody}
            check={bodyCheck}
            multiline
            rows={mode === 'postmortem' ? 6 : 4}
            kind={mode === 'postmortem' ? undefined : incident.kind}
            classification={incident.classification}
            templateStatuses={templateStatuses}
            preview
            data-testid="status-compose-body"
          />
        </>
      )}
      {blockedReason && (
        <Typography level="body-xs" data-testid="status-compose-hint" sx={{ color: 'admin.inkMuted' }}>
          {blockedReason}
        </Typography>
      )}
      <Stack direction="row" justifyContent="flex-end">
        <Button
          loading={write.isPending}
          disabled={blockedReason !== null}
          onClick={() => void submit()}
          data-testid="status-compose-submit"
        >
          {submitLabel}
        </Button>
      </Stack>
      {publicWrite && (
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
          Public as soon as it is saved.
        </Typography>
      )}
    </Stack>
  );
}

/** Retracts a published incident, or discards a draft; the route is full admin only for both. */
export function RetractControl({ incident, onStale }: { incident: StatusIncidentRow; onStale: () => void }) {
  const { isFull } = useStatusPermissions();
  const write = useStatusWrite();
  const [retracting, setRetracting] = useState(false);
  const draft = !incident.published;

  const retract = async (reason: string) => {
    try {
      const response = await write.mutateAsync({
        method: 'POST',
        path: `/incidents/${incident.publicId}/retract`,
        body: { version: incident.version, reason },
      });
      announceWrite(response, draft ? 'Draft discarded' : 'Incident retracted');
      setRetracting(false);
    } catch (error) {
      const failure = classifyStatusWriteError(error);
      if (failure.kind === 'stale') onStale();
      if (failure.kind !== 'cancelled') toast.error(failure.message);
      throw error;
    }
  };

  return (
    <>
      <Stack direction="row" justifyContent="flex-start" alignItems="center" gap={1}>
        <Button
          variant="outlined"
          color="danger"
          size="sm"
          disabled={!isFull}
          onClick={() => setRetracting(true)}
          data-testid="status-incident-retract-btn"
        >
          {draft ? 'Discard draft' : 'Retract incident'}
        </Button>
        {!isFull && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            {FULL_ADMIN_REASON}
          </Typography>
        )}
      </Stack>
      <ActionDialog
        open={retracting}
        onClose={() => setRetracting(false)}
        title={draft ? 'Discard draft' : 'Retract incident'}
        description={
          draft
            ? 'Discards this draft. It was never public.'
            : 'Removes the incident from the public page and its history. Use it for an incident declared in error.'
        }
        reasonPresets={ADMIN_REASON_PRESETS.statusIncidentRetract}
        confirmLabel={draft ? 'Discard draft' : 'Retract incident'}
        tone="danger"
        onConfirm={retract}
        data-testid="status-retract-dialog"
      />
    </>
  );
}

/** Raising to security is open to status managers; lowering is full admin only. Both need a recent step-up. */
function ClassificationControl({ incident, onStale }: { incident: StatusIncidentRow; onStale: () => void }) {
  const { isFull } = useStatusPermissions();
  const write = useStatusWrite();
  const [confirming, setConfirming] = useState(false);
  const security = incident.classification === 'security';

  const change = async () => {
    try {
      const response = await write.mutateAsync({
        method: 'PATCH',
        path: `/incidents/${incident.publicId}`,
        body: { version: incident.version, classification: security ? 'standard' : 'security' },
      });
      announceWrite(response, security ? 'Classification lowered' : 'Classification raised');
      setConfirming(false);
    } catch (error) {
      const failure = classifyStatusWriteError(error);
      if (failure.kind === 'cancelled') return;
      if (failure.kind === 'stale') onStale();
      toast.error(failure.message);
      throw error;
    }
  };

  return (
    <Stack direction="row" alignItems="center" gap={1} flexWrap="wrap" data-testid="status-incident-classification-row">
      <Typography level="body-sm">Classification: {security ? 'Security' : 'Standard'}</Typography>
      <Button
        size="sm"
        variant="outlined"
        loading={write.isPending}
        disabled={security && !isFull}
        onClick={() => (security ? void change().catch(() => undefined) : setConfirming(true))}
        data-testid="status-incident-classification-btn"
      >
        {security ? 'Lower to standard' : 'Raise to security'}
      </Button>
      {security && !isFull && (
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
          {FULL_ADMIN_REASON}
        </Typography>
      )}
      <ActionDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Raise to security"
        description="Once raised, only a full administrator can update this incident or lower it again."
        reasonPresets={[]}
        reasonAudited={false}
        reasonRequired={false}
        confirmLabel="Raise to security"
        onConfirm={change}
        data-testid="status-classification-dialog"
      />
    </Stack>
  );
}

export function IncidentPanel({
  incident,
  components = [],
  onStale,
}: {
  incident: StatusIncidentRow;
  components?: StatusIncidentDetail['components'];
  onStale: () => void;
}) {
  const { canManage, isFull } = useStatusPermissions();
  const [correcting, setCorrecting] = useState<string | null>(null);
  const now = useNow();

  const latest = incident.updates?.[incident.updates.length - 1];
  const correctable =
    canManage &&
    incident.published &&
    !incident.retracted &&
    latest !== undefined &&
    now - Date.parse(latest.at) <= CORRECTION_WINDOW_MS &&
    !(incident.classification === 'security' && !isFull)
      ? latest
      : undefined;
  const activeCorrection = correcting && latest?.updateId === correcting ? latest : undefined;
  const firstUpdate = incident.firstPublishedAt
    ? Date.parse(incident.firstPublishedAt) - Date.parse(incident.detectedAt ?? incident.startedAt)
    : NaN;
  const showFirstUpdate = incident.kind === 'incident';
  const showTimings = incident.published && !incident.retracted && (showFirstUpdate || !!incident.postmortemDueAt);

  return (
    <Stack gap={2}>
      {incident.retracted && (
        <Typography level="body-sm" data-testid="status-incident-retracted">
          Retracted {formatStamp(incident.retracted.at)}: {incident.retracted.reason}
        </Typography>
      )}
      {showTimings && (
        <StatStrip aria-label="Incident timings">
          {showFirstUpdate && (
            <StatTile
              label="Time to first public update"
              value={Number.isFinite(firstUpdate) ? durationLabel(firstUpdate) : '-'}
            />
          )}
          {incident.postmortemDueAt && (
            <StatTile label="Postmortem due" value={formatStamp(incident.postmortemDueAt)} />
          )}
        </StatStrip>
      )}
      <Timeline
        incident={incident}
        correctableId={activeCorrection ? undefined : correctable?.updateId}
        onCorrect={setCorrecting}
      />
      {activeCorrection && (
        <CorrectUpdate
          incident={incident}
          update={activeCorrection}
          onDone={() => setCorrecting(null)}
          onStale={onStale}
        />
      )}
      {incident.postmortem && (incident.postmortem.url || incident.postmortem.body) && (
        <Box data-testid="status-incident-postmortem">
          <Typography level="title-sm">Postmortem</Typography>
          {incident.postmortem.url && (
            <Typography level="body-sm" sx={{ overflowWrap: 'anywhere' }}>
              {incident.postmortem.url}
            </Typography>
          )}
          {incident.postmortem.body && (
            <Typography level="body-sm" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {incident.postmortem.body}
            </Typography>
          )}
        </Box>
      )}
      {canManage && (incident.internalNotes?.length ?? 0) > 0 && (
        <Box data-testid="status-incident-notes">
          <Typography level="title-sm">Internal notes</Typography>
          <Stack gap={0.75} sx={{ mt: 0.5 }}>
            {incident.internalNotes?.map((note, index) => (
              <Typography key={`${index}-${note.at}`} level="body-sm" sx={{ whiteSpace: 'pre-wrap' }}>
                {formatStamp(note.at)}: {note.body}
              </Typography>
            ))}
          </Stack>
        </Box>
      )}
      {canManage && !incident.retracted && (
        <>
          <ClassificationControl incident={incident} onStale={onStale} />
          <Compose incident={incident} components={components} onStale={onStale} />
          <RetractControl incident={incident} onStale={onStale} />
        </>
      )}
    </Stack>
  );
}
