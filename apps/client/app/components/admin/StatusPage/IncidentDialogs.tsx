import { useState } from 'react';
import { FormControl, FormHelperText, FormLabel, Input, Option, Select, Stack, Textarea, Typography } from '@mui/joy';
import { OVERALL_IMPACTS, TEXT_LIMITS, type ComponentImpact, type OverallImpact } from '@bike4mind/common/status';
import {
  useCreateIncidentDraft,
  useIncidentAction,
  type IncidentAction,
  type IncidentWriteResult,
  type StatusComponentRow,
  type StatusIncident,
  type TextWarning,
} from '@client/app/hooks/data/statusPage';
import { ADMIN_REASON_PRESETS, ActionDialog, SegmentedControl, useFullAdminOnlyReason } from '../shared';
import {
  AUTHORABLE_STATUSES,
  COMPONENT_IMPACT_LABELS,
  IMPACT_LABELS,
  INCIDENT_STATUS_LABELS,
  type AuthorableStatus,
} from './statusPageLabels';
import { classifyWriteFailure, TextWarningsAlert, WriteErrorAlert } from './statusWriteErrors';

export type IncidentDialogMode = 'publish' | 'update' | 'resolve' | 'reopen' | 'note' | 'retract';

const MODE_COPY: Record<
  IncidentDialogMode,
  { title: string; description: string; confirm: string; done: string; bodyLabel?: string }
> = {
  publish: {
    title: 'Publish incident',
    description: 'The incident and its first update appear on the public status page right away.',
    confirm: 'Publish incident',
    done: 'Incident published.',
  },
  update: {
    title: 'Post update',
    description: 'Posts a public update. The update text is the record of why this changed.',
    confirm: 'Post update',
    done: 'Update posted.',
    bodyLabel: 'Public update',
  },
  resolve: {
    title: 'Resolve incident',
    description: 'Closes the incident on the public page with this final update.',
    confirm: 'Resolve incident',
    done: 'Incident resolved.',
    bodyLabel: 'Final public update',
  },
  reopen: {
    title: 'Reopen incident',
    description: 'Reopens the incident on the public page with this update.',
    confirm: 'Reopen incident',
    done: 'Incident reopened.',
    bodyLabel: 'Public update',
  },
  note: {
    title: 'Add internal note',
    description: 'Visible to admins only. A note never reaches the public page.',
    confirm: 'Add note',
    done: 'Note added.',
    bodyLabel: 'Note',
  },
  retract: {
    title: 'Retract incident',
    description: 'Removes the incident from the public page and every feed from now on.',
    confirm: 'Retract incident',
    done: 'Incident retracted.',
  },
};

const BODY_MODES: ReadonlySet<IncidentDialogMode> = new Set(['update', 'resolve', 'reopen', 'note']);
const PUBLIC_MODES: ReadonlySet<IncidentDialogMode> = new Set(['publish', 'update', 'resolve', 'reopen']);

/** Text-policy warnings from the last attempt; acknowledging them sends their codes with the retry. */
function useTextWarnings() {
  const [warnings, setWarnings] = useState<TextWarning[] | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  return {
    warnings,
    acknowledged,
    setAcknowledged,
    clear: () => setWarnings(null),
    show: (next: TextWarning[]) => {
      setWarnings(next);
      setAcknowledged(false);
    },
    codes: () => (warnings && acknowledged ? warnings.map(warning => warning.code) : undefined),
    blocked: warnings && !acknowledged ? 'Check the text warnings, or edit the text.' : null,
  };
}

type ActionDialogProps = {
  incident: StatusIncident;
  mode: IncidentDialogMode;
  onClose: () => void;
  onDone: (result: IncidentWriteResult, message: string) => void;
};

/** Mount it only while open: its drafts reset with each mount. */
export function IncidentActionDialog({ incident, mode, onClose, onDone }: ActionDialogProps) {
  const action = useIncidentAction();
  const fullAdminReason = useFullAdminOnlyReason();
  const warnings = useTextWarnings();
  const copy = MODE_COPY[mode];
  const maintenance = incident.kind === 'maintenance';
  const [body, setBody] = useState('');
  const [status, setStatus] = useState<AuthorableStatus>(
    (AUTHORABLE_STATUSES as readonly string[]).includes(incident.status)
      ? (incident.status as AuthorableStatus)
      : 'investigating'
  );
  const [outcome, setOutcome] = useState<'completed' | 'cancelled'>('completed');
  const [error, setError] = useState<unknown>(null);
  const testId = `status-incident-${mode}-dialog`;
  const needsBody = BODY_MODES.has(mode);
  const bodyLimit = mode === 'note' ? 4_000 : TEXT_LIMITS.updateBody;

  const fullAdminBlock =
    mode === 'retract' || (PUBLIC_MODES.has(mode) && incident.classification === 'security') ? fullAdminReason : null;
  const blockedReason =
    fullAdminBlock ??
    (needsBody && !body.trim() ? `Write the ${copy.bodyLabel?.toLowerCase()} first.` : null) ??
    (needsBody && body.length > bodyLimit ? `Keep it under ${bodyLimit.toLocaleString('en-US')} characters.` : null) ??
    warnings.blocked;

  const buildAction = (reason: string): IncidentAction => {
    const acknowledgedWarnings = warnings.codes();
    switch (mode) {
      case 'publish':
        return { kind: 'publish', acknowledgedWarnings };
      case 'update':
        return { kind: 'update', status: maintenance ? 'scheduled' : status, body, acknowledgedWarnings };
      case 'resolve':
        return { kind: 'resolve', body, ...(maintenance ? { outcome } : {}), acknowledgedWarnings };
      case 'reopen':
        return { kind: 'reopen', body, acknowledgedWarnings };
      case 'note':
        return { kind: 'note', body };
      case 'retract':
        return { kind: 'retract', reason };
    }
  };

  const submit = async (reason: string) => {
    setError(null);
    try {
      const result = await action.mutateAsync({
        publicId: incident.publicId,
        version: incident.version,
        action: buildAction(reason),
      });
      onDone(result, copy.done);
    } catch (failure) {
      const kind = classifyWriteFailure(failure);
      if (kind && 'warnings' in kind) warnings.show(kind.warnings);
      else if (kind) setError(kind.error);
      throw failure;
    }
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title={copy.title}
      description={copy.description}
      reasonPresets={ADMIN_REASON_PRESETS.statusRetract}
      reasonRequired={mode === 'retract'}
      confirmLabel={copy.confirm}
      tone={mode === 'retract' ? 'danger' : 'neutral'}
      typedConfirm={mode === 'retract' ? { expected: incident.publicId, noun: 'incident id' } : undefined}
      blockedReason={blockedReason}
      pending={action.isPending}
      onConfirm={submit}
      data-testid={testId}
    >
      <Stack gap={2}>
        <Typography level="body-sm" sx={{ color: 'admin.ink' }} data-testid={`${testId}-title`}>
          {incident.title}
        </Typography>
        {mode === 'update' && !maintenance && (
          <SegmentedControl
            options={AUTHORABLE_STATUSES.map(value => ({ value, label: INCIDENT_STATUS_LABELS[value] }))}
            value={status}
            onChange={setStatus}
            aria-label="Status"
            data-testid={`${testId}-status`}
          />
        )}
        {mode === 'resolve' && maintenance && (
          <SegmentedControl
            options={[
              { value: 'completed', label: 'Completed' },
              { value: 'cancelled', label: 'Cancelled' },
            ]}
            value={outcome}
            onChange={setOutcome}
            aria-label="Outcome"
            data-testid={`${testId}-outcome`}
          />
        )}
        {needsBody && (
          <FormControl>
            <FormLabel>{copy.bodyLabel}</FormLabel>
            <Textarea
              minRows={3}
              maxRows={10}
              value={body}
              onChange={event => {
                setBody(event.target.value);
                warnings.clear();
              }}
              slotProps={{ textarea: { 'data-testid': `${testId}-body` } }}
            />
            <FormHelperText>
              {mode === 'note' ? 'Admins only.' : 'Shown on the public status page. Markdown links are allowed.'}
            </FormHelperText>
          </FormControl>
        )}
        {warnings.warnings && (
          <TextWarningsAlert
            warnings={warnings.warnings}
            acknowledged={warnings.acknowledged}
            onAcknowledge={warnings.setAcknowledged}
            testId={`${testId}-warnings`}
          />
        )}
        <WriteErrorAlert error={error} testId={`${testId}-error`} />
      </Stack>
    </ActionDialog>
  );
}

type CreateDialogProps = {
  components: readonly StatusComponentRow[];
  onClose: () => void;
  onDone: (incident: StatusIncident) => void;
};

const INCIDENT_IMPACTS = OVERALL_IMPACTS.filter(impact => impact !== 'none');
const COMPONENT_IMPACT_OPTIONS = (Object.keys(COMPONENT_IMPACT_LABELS) as ComponentImpact[]).map(value => ({
  value,
  label: COMPONENT_IMPACT_LABELS[value],
}));

/** A new incident starts as a draft: nothing is public until it is published. */
export function CreateIncidentDialog({ components, onClose, onDone }: CreateDialogProps) {
  const create = useCreateIncidentDraft();
  const warnings = useTextWarnings();
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [impact, setImpact] = useState<OverallImpact>('minor');
  const [slugs, setSlugs] = useState<string[]>([]);
  const [componentImpact, setComponentImpact] = useState<ComponentImpact>('degraded');
  const [error, setError] = useState<unknown>(null);
  const testId = 'status-incident-create-dialog';
  const selectable = components.filter(component => !component.retiredAt && component.visibility === 'public');

  const blockedReason =
    (!title.trim() ? 'Give the incident a title.' : null) ??
    (title.length > TEXT_LIMITS.title ? `Keep the title under ${TEXT_LIMITS.title} characters.` : null) ??
    (!body.trim() ? 'Write the first public update.' : null) ??
    (body.length > TEXT_LIMITS.updateBody ? `Keep the update under ${TEXT_LIMITS.updateBody} characters.` : null) ??
    warnings.blocked;

  const submit = async () => {
    setError(null);
    try {
      const result = await create.mutateAsync({
        kind: 'incident',
        title,
        body,
        impact,
        components: slugs.map(slug => ({ slug, impact: componentImpact })),
        acknowledgedWarnings: warnings.codes(),
      });
      onDone(result.incident);
    } catch (failure) {
      const kind = classifyWriteFailure(failure);
      if (kind && 'warnings' in kind) warnings.show(kind.warnings);
      else if (kind) setError(kind.error);
      throw failure;
    }
  };

  const edit = (setter: (value: string) => void) => (value: string) => {
    setter(value);
    warnings.clear();
  };

  return (
    <ActionDialog
      open
      onClose={onClose}
      title="New incident"
      description="Saves a draft. Nothing reaches the public page until you publish it."
      reasonPresets={[]}
      reasonRequired={false}
      confirmLabel="Save draft"
      blockedReason={blockedReason}
      pending={create.isPending}
      onConfirm={submit}
      data-testid={testId}
    >
      <Stack gap={2}>
        <FormControl>
          <FormLabel>Title</FormLabel>
          <Input
            value={title}
            onChange={event => edit(setTitle)(event.target.value)}
            placeholder="Slow responses in chat"
            slotProps={{ input: { 'data-testid': `${testId}-title` } }}
          />
        </FormControl>
        <FormControl>
          <FormLabel>First public update</FormLabel>
          <Textarea
            minRows={3}
            maxRows={10}
            value={body}
            onChange={event => edit(setBody)(event.target.value)}
            slotProps={{ textarea: { 'data-testid': `${testId}-body` } }}
          />
        </FormControl>
        <FormControl>
          <FormLabel>Impact</FormLabel>
          <SegmentedControl
            options={INCIDENT_IMPACTS.map(value => ({ value, label: IMPACT_LABELS[value] }))}
            value={impact}
            onChange={setImpact}
            aria-label="Impact"
            data-testid={`${testId}-impact`}
          />
        </FormControl>
        <FormControl>
          <FormLabel>Affected components</FormLabel>
          <Select
            multiple
            value={slugs}
            onChange={(_, value) => setSlugs(value)}
            placeholder="None"
            slotProps={{ button: { 'data-testid': `${testId}-components` } }}
          >
            {selectable.map(component => (
              <Option
                key={component.publicSlug}
                value={component.publicSlug}
                data-testid={`${testId}-component-${component.publicSlug}`}
              >
                {component.name}
              </Option>
            ))}
          </Select>
        </FormControl>
        {slugs.length > 0 && (
          <FormControl>
            <FormLabel>Component impact</FormLabel>
            <SegmentedControl
              options={COMPONENT_IMPACT_OPTIONS}
              value={componentImpact}
              onChange={setComponentImpact}
              aria-label="Component impact"
              data-testid={`${testId}-component-impact`}
            />
          </FormControl>
        )}
        {warnings.warnings && (
          <TextWarningsAlert
            warnings={warnings.warnings}
            acknowledged={warnings.acknowledged}
            onAcknowledge={warnings.setAcknowledged}
            testId={`${testId}-warnings`}
          />
        )}
        <WriteErrorAlert error={error} testId={`${testId}-error`} />
      </Stack>
    </ActionDialog>
  );
}
