import React from 'react';
import { Alert, Box, Button, Chip, CircularProgress, Sheet, Stack, Table, Typography } from '@mui/joy';
import type { ColorPaletteProp } from '@mui/joy';
import { LAKE_CONFIG_EVENT_VALUE_FIELDS, LAKE_MEMBERSHIP_CHANGE_AUDIT_RETENTION_DAYS } from '@bike4mind/common';
import type {
  DataLakeGroundingMode,
  DataLakeOrigin,
  DataLakeStatus,
  LakeConfigChangeAction,
  LakeConfigChangeField,
  LakeConfigHistoryConfigEntry,
  LakeConfigHistoryEntry,
  LakeConfigHistoryFileAction,
  LakeConfigHistoryFileEntry,
  LakeConfigHistoryFieldChange,
  LakeConfigHistoryFingerprintChange,
  LakeConfigHistoryView,
  LakeConfigLiteralValue,
  LakeConfigUndoResult,
  LakeManageRung,
} from '@bike4mind/common';

/**
 * Human labels for every audited field. A TOTAL map, like the producer-side
 * `LAKE_CONFIG_FIELD_AUDIT`: a newly audited field that nobody labels here is a COMPILE error rather
 * than a history row reading `requiredPassageTokenTarget` at an owner.
 */
const FIELD_LABEL: Record<LakeConfigChangeField, string> = {
  name: 'Name',
  slug: 'Slug',
  description: 'Description',
  systemPrompt: 'System prompt',
  preferredSystemPromptId: 'Preferred system prompt',
  groundingMode: 'Grounding mode',
  requiredPassageTokenTarget: 'Passage token target',
  fileTagPrefix: 'File tag prefix',
  datalakeTag: 'Data lake tag',
  requiredUserTag: 'Required user tag',
  requiredEntitlement: 'Required entitlement',
  organizationId: 'Organization',
  isPublic: 'Public',
  auditQueryTextEnabled: 'Query-text auditing',
  injectPromptForReaders: 'Prompt for readers',
  lakeMemoryEnabled: 'Lake memory',
  status: 'Status',
  origin: 'Origin',
  createdByUserId: 'Created by',
  ownerKind: 'Owner kind',
  releasedAt: 'Released at',
  researchBudgetMonthlyUsd: 'Monthly research budget (USD)',
  effectiveOwnerUserId: 'Owner',
  accessGrant: 'Access grant',
  proposalReview: 'Proposal review',
  researchConfig: 'Research configuration',
  researchRun: 'Research run',
  upload: 'Upload',
};

/** Total, for the same reason as FIELD_LABEL. */
const ACTION_LABEL: Record<LakeConfigChangeAction, string> = {
  update: 'Settings updated',
  visibility: 'Visibility changed',
  'transfer-ownership': 'Ownership transferred',
  'transfer-to-platform': 'Transferred to the platform',
  archive: 'Archived',
  unarchive: 'Unarchived',
  delete: 'Deleted',
  restore: 'Restored',
  // Accept-time wording on purpose: the event is recorded when the purge is ACCEPTED, not when the
  // sweep finishes, so 'Purged' would claim a completion this row cannot vouch for.
  purge: 'Permanent deletion accepted',
  promote: 'Went live',
  demote: 'Moved back to draft',
  // Historical only - no code path emits this anymore (see the action's own doc comment).
  'auto-activate': 'Activated automatically',
  'grant-access': 'Access granted',
  'revoke-access': 'Access revoked',
  // Says WHY ownership moved, not just that it did: nobody requested this one, so wording that
  // matched 'Ownership transferred' would read as a deliberate handover an owner could go looking
  // for in vain.
  'membership-succession': 'Ownership passed on (creator left the org)',
  'approve-proposal': 'Proposal approved',
  'auto-approve-proposal': 'Proposal added by rule',
  'decline-proposal': 'Proposal declined',
  'restore-proposal': 'Proposal restored',
  'create-research-config': 'Research configuration created',
  'update-research-config': 'Research configuration updated',
  'delete-research-config': 'Research configuration deleted',
  'start-research-run': 'Research run started',
  'complete-research-run': 'Research run finished',
  create: 'Data lake created',
  'upload-files': 'Files uploaded',
  'platform-access': 'Platform access changed',
  release: 'Released',
  'pull-back': 'Pulled back',
  'platform-budget': 'Research budget changed',
};

/**
 * Total over DataLakeStatus. Matches the wording the rest of the lake UI uses - an `active` lake is
 * "Live" there (the Go live action, the draft notices), so the raw enum would read as a
 * different state.
 */
export const STATUS_LABEL: Record<DataLakeStatus, string> = {
  draft: 'Draft',
  active: 'Live',
  archiving: 'Archiving',
  archived: 'Archived',
  unarchiving: 'Unarchiving',
  restoring: 'Restoring',
  deleting: 'Deleting',
  deleted: 'Deleted',
  purging: 'Purging',
};

/** Total. Matches the settings modal's pickers, minus its "(recommended)" hint, which is advice
 *  for choosing a mode and reads oddly in a record of one. */
const GROUNDING_MODE_LABEL: Record<DataLakeGroundingMode, string> = {
  retrieve: 'Retrieve',
  inline: 'Inline into the prompt',
  'auto-by-size': 'Auto (decide by size)',
};

/** Total. Matches the settings modal's origin picker. */
const ORIGIN_LABEL: Record<DataLakeOrigin, string> = {
  curated: 'Curated',
  'connector-fed': 'Connector-fed',
};

/** The enum-valued fields whose stored values render through a label map. */
const ENUM_VALUE_LABEL: Partial<Record<LakeConfigChangeField, Record<string, string>>> = {
  status: STATUS_LABEL,
  groundingMode: GROUNDING_MODE_LABEL,
  origin: ORIGIN_LABEL,
};

/**
 * Total. `platform-admin` is the one rung rendered as a WARNING: every other rung belongs to someone
 * with a standing relationship to the lake, so a support-side edit is the case an owner most needs to
 * spot in this list - which is the whole reason the producer records the rung at all.
 */
const RUNG_LABEL: Record<LakeManageRung, { label: string; color: ColorPaletteProp }> = {
  'platform-admin': { label: 'Platform admin', color: 'warning' },
  'grant-owner': { label: 'Owner', color: 'primary' },
  creator: { label: 'Creator', color: 'primary' },
  'grant-curator': { label: 'Curator', color: 'success' },
  'org-admin': { label: 'Org admin', color: 'neutral' },
  'org-grant': { label: 'Org grant', color: 'neutral' },
  system: { label: 'System', color: 'neutral' },
};

// The zone is printed because other lake surfaces (Spend) group by UTC day, so an unlabelled local
// time invites a reader to line the two up wrongly.
const fmtDateTime = (d: Date | string): string =>
  new Date(d).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

const fmtDate = (d: Date | string): string => new Date(d).toLocaleDateString(undefined, { dateStyle: 'medium' });

/**
 * One side of a bounded field's move. An ABSENT key means the field was unset on that side - the
 * producer's way of recording a set or a clear without a sentinel - so it renders as "not set"
 * rather than as an empty cell a reader would mistake for a rendering bug.
 */
export function describeLakeConfigValue(
  value: LakeConfigLiteralValue | undefined,
  /** Resolves a user id to a display name; absent ids fall back to the raw id. */
  userNames?: Record<string, string>
): string {
  if (value === undefined || value === null || value === '') return 'not set';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  const raw = String(value);
  if (!userNames) return raw;
  // Comma-joined because a transfer records the whole prior-owner set in one scalar - see
  // ownershipChange. Each part degrades to its own raw id, so one unresolvable member of the set
  // does not take the resolvable ones down with it.
  return raw
    .split(',')
    .map(part => userNames[part] ?? part)
    .join(', ');
}

/**
 * A long free-text field's move, described WITHOUT reproducing it - the whole point of the
 * fingerprint form. Lengths are code points, as stored.
 *
 * `textUnchanged` is resolved server-side (the client never sees the hashes it was derived from):
 * it means the trimmed text is identical, so the recorded move was whitespace-only. Saying
 * "formatting only" is more honest than "replaced", which would send an owner hunting for a change
 * to the prompt's meaning that never happened.
 */
export function describeLakeConfigFingerprint(change: LakeConfigHistoryFingerprintChange): string {
  const { beforeFingerprint: before, afterFingerprint: after } = change;
  if (!before.present && !after.present) return 'still not set';
  if (!before.present) return `set (${after.length} chars)`;
  if (!after.present) return `cleared (was ${before.length} chars)`;
  if (change.textUnchanged) return `formatting only (${after.length} chars)`;
  return `replaced (${before.length} -> ${after.length} chars)`;
}

/** The fields whose values are user ids - the only ones a name lookup may be applied to. Must stay
 *  in sync with IDENTITY_VALUE_FIELDS in assembleLakeConfigHistory, which decides what gets
 *  resolved server-side; a field listed here but not there simply renders its raw id. */
const IDENTITY_VALUE_FIELDS = new Set<LakeConfigChangeField>(['effectiveOwnerUserId', 'createdByUserId']);

const EVENT_VALUE_FIELDS = new Set<LakeConfigChangeField>(LAKE_CONFIG_EVENT_VALUE_FIELDS);

const isUnset = (value: LakeConfigLiteralValue | undefined): boolean =>
  value === undefined || value === null || value === '';

/**
 * A stored value, with enum fields mapped to their UI label. Unknown values degrade to the raw
 * value; `Object.hasOwn` keeps a stored string like `constructor` from resolving to a prototype member.
 */
const describeFieldValue = (
  field: LakeConfigChangeField,
  value: LakeConfigLiteralValue | undefined,
  names?: Record<string, string>
): string => {
  const labels = ENUM_VALUE_LABEL[field];
  if (labels && typeof value === 'string' && Object.hasOwn(labels, value)) return labels[value];
  return describeLakeConfigValue(value, names);
};

/** The right-hand cell for one changed field, per arm of the discriminated union. */
export function describeLakeConfigChange(
  change: LakeConfigHistoryFieldChange,
  userNames?: Record<string, string>
): string {
  if (change.kind === 'fingerprint') {
    return describeLakeConfigFingerprint(change);
  }
  const names = IDENTITY_VALUE_FIELDS.has(change.field) ? userNames : undefined;
  const clipped = change.truncated ? ' (clipped)' : '';
  const before = describeFieldValue(change.field, change.before, names);
  const after = describeFieldValue(change.field, change.after, names);
  if (EVENT_VALUE_FIELDS.has(change.field)) return `${after}${clipped}`;
  if (isUnset(change.before) && !isUnset(change.after)) return `set to ${after}${clipped}`;
  if (!isUnset(change.before) && isUnset(change.after)) return `cleared (was ${before})${clipped}`;
  return `${before} -> ${after}${clipped}`;
}

/**
 * Label lookups that DEGRADE rather than throw. The maps above are total over today's vocabulary and
 * must stay that way - that compile guard is the point - but these rows are retained for 1095-3650
 * days, so a row can outlive the enum that named it (a rung renamed or dropped in a later release).
 * An unguarded `RUNG_LABEL[...]` would then return undefined and `.label` would throw, taking the
 * WHOLE history table down; the honest fallback is to show the raw stored value.
 */
const rungLabel = (rung: LakeManageRung): { label: string; color: ColorPaletteProp } =>
  Object.hasOwn(RUNG_LABEL, rung) ? RUNG_LABEL[rung] : { label: rung, color: 'neutral' };

const fieldLabel = (field: LakeConfigChangeField): string =>
  Object.hasOwn(FIELD_LABEL, field) ? FIELD_LABEL[field] : field;

const actionLabel = (action: LakeConfigChangeAction): string =>
  Object.hasOwn(ACTION_LABEL, action) ? ACTION_LABEL[action] : action;

/** Total over the file arm's actions. */
const FILE_ACTION_LABEL: Record<LakeConfigHistoryFileAction, string> = {
  'file-added': 'File added',
  'file-removed': 'File removed',
};

/** What a row needs to offer Undo. Absent when the surface cannot undo (a reader, or an older host). */
interface UndoControls {
  busyEventId: string | null;
  errors: Record<string, string>;
  notes: Record<string, string[]>;
  onUndo: (eventId: string) => void;
}

/** The Undo button, the Undone marker, or the reason a row has neither. */
function UndoCell({ entry, undo }: { entry: LakeConfigHistoryEntry; undo?: UndoControls }) {
  const error = undo?.errors[entry.eventId];
  const notes = undo?.notes[entry.eventId] ?? [];
  return (
    <Stack gap={0.5} alignItems="flex-start" data-testid="datalake-config-history-undo-cell">
      {entry.undone ? (
        <Chip size="sm" variant="soft" color="neutral" data-testid="datalake-config-history-undone-chip">
          Undone
        </Chip>
      ) : entry.undoable && undo ? (
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          loading={undo.busyEventId === entry.eventId}
          disabled={undo.busyEventId !== null && undo.busyEventId !== entry.eventId}
          onClick={() => undo.onUndo(entry.eventId)}
          data-testid="datalake-config-history-undo-btn"
        >
          Undo
        </Button>
      ) : entry.undoNote ? (
        <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-config-history-undo-note">
          {entry.undoNote}
        </Typography>
      ) : null}
      {error && (
        <Typography level="body-xs" color="danger" role="alert" data-testid="datalake-config-history-undo-error">
          {error}
        </Typography>
      )}
      {notes.map(note => (
        <Typography
          key={note}
          level="body-xs"
          textColor="text.tertiary"
          data-testid="datalake-config-history-undo-result-note"
        >
          {note}
        </Typography>
      ))}
    </Stack>
  );
}

function FileRow({ entry, undo }: { entry: LakeConfigHistoryFileEntry; undo?: UndoControls }) {
  const who = entry.principalName ?? entry.principalId;
  const label = Object.hasOwn(FILE_ACTION_LABEL, entry.action) ? FILE_ACTION_LABEL[entry.action] : entry.action;
  return (
    <tr data-testid="datalake-config-history-file-row">
      <td>
        <Typography level="body-sm">{fmtDateTime(entry.changedAt)}</Typography>
        <Typography level="body-xs" textColor="text.tertiary">
          {label}
        </Typography>
      </td>
      <td>
        <Typography level="body-sm" noWrap title={who} data-testid="datalake-config-history-who">
          {who}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary" noWrap>
          {entry.principalKind}
        </Typography>
      </td>
      <td>
        <Chip size="sm" variant="soft" color="neutral">
          {entry.origin === 'connector' ? 'Connector' : 'Person'}
        </Chip>
      </td>
      <td>
        <Box data-testid="datalake-config-history-change">
          <Typography level="body-xs" fontWeight="lg">
            File
          </Typography>
          <Typography
            level="body-xs"
            textColor="text.tertiary"
            noWrap
            title={entry.target.id}
            data-testid="datalake-config-history-file-name"
          >
            {entry.fileName ?? entry.target.id}
          </Typography>
        </Box>
      </td>
      <td>
        <UndoCell entry={entry} undo={undo} />
      </td>
    </tr>
  );
}

function ChangeRow({
  entry,
  userNames,
  undo,
}: {
  entry: LakeConfigHistoryEntry;
  userNames: Record<string, string>;
  undo?: UndoControls;
}) {
  if (entry.kind === 'file') return <FileRow entry={entry} undo={undo} />;
  return <ConfigRow entry={entry} userNames={userNames} undo={undo} />;
}

function ConfigRow({
  entry,
  userNames,
  undo,
}: {
  entry: LakeConfigHistoryConfigEntry;
  userNames: Record<string, string>;
  undo?: UndoControls;
}) {
  const rung = rungLabel(entry.manageRung);
  const who = entry.principalName ?? entry.principalId;
  const whoKind = `${entry.principalKind}${entry.onBehalfOfUserId ? ` (for ${entry.onBehalfOfName ?? entry.onBehalfOfUserId})` : ''}`;
  return (
    <tr data-testid="datalake-config-history-row">
      <td>
        <Typography level="body-sm">{fmtDateTime(entry.changedAt)}</Typography>
        <Typography level="body-xs" textColor="text.tertiary">
          {actionLabel(entry.action)}
        </Typography>
      </td>
      {/* Joy tables are fixed-layout, so an unresolved id (one unbreakable token) would paint over
          the next column. Truncate instead; `title` keeps the full value. Same cell as the access
          history's HistoryRow in DataLakeAccessModal. */}
      <td>
        <Typography level="body-sm" noWrap title={who} data-testid="datalake-config-history-who">
          {who}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary" noWrap title={whoKind}>
          {whoKind}
        </Typography>
      </td>
      <td>
        <Chip
          size="sm"
          variant="soft"
          color={rung.color}
          data-testid={`datalake-config-history-rung-${entry.manageRung}`}
        >
          {rung.label}
        </Chip>
      </td>
      <td>
        <Stack gap={0.5}>
          {entry.changes.map((change, i) => (
            <Box key={`${change.field}-${i}`} data-testid="datalake-config-history-change">
              <Typography level="body-xs" fontWeight="lg">
                {fieldLabel(change.field)}
              </Typography>
              <Typography level="body-xs" textColor="text.tertiary">
                {describeLakeConfigChange(change, userNames)}
              </Typography>
            </Box>
          ))}
        </Stack>
      </td>
      <td>
        <UndoCell entry={entry} undo={undo} />
      </td>
    </tr>
  );
}

export interface LakeConfigHistorySectionProps {
  view: LakeConfigHistoryView | undefined;
  isLoading: boolean;
  error: unknown;
  /**
   * Reverses one row. A rejection's message is shown inline under the row, so the caller turns a
   * server refusal into a readable Error. Omit to render History without Undo.
   */
  onUndo?: (eventId: string) => Promise<LakeConfigUndoResult>;
}

/**
 * The owner-facing config-change history for one lake (#1769): who changed how this lake answers,
 * what moved, and which manage rung authorized it.
 *
 * Purely presentational - all data arrives via props, no fetching here - so it needs no
 * QueryClientProvider in tests, and it can be mounted from any surface that already holds the view
 * (today the settings modal; the owner access panel once #1672 lands).
 */
export function LakeConfigHistorySection({ view, isLoading, error, onUndo }: LakeConfigHistorySectionProps) {
  const [busyEventId, setBusyEventId] = React.useState<string | null>(null);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [notes, setNotes] = React.useState<Record<string, string[]>>({});

  const undo: UndoControls | undefined = onUndo
    ? {
        busyEventId,
        errors,
        notes,
        onUndo: eventId => {
          setBusyEventId(eventId);
          setErrors(({ [eventId]: _cleared, ...rest }) => rest);
          onUndo(eventId)
            .then(result => setNotes(prev => ({ ...prev, [eventId]: result.notes })))
            .catch((err: unknown) =>
              setErrors(prev => ({
                ...prev,
                [eventId]: err instanceof Error && err.message ? err.message : 'Could not undo this change.',
              }))
            )
            .finally(() => setBusyEventId(null));
        },
      }
    : undefined;

  return (
    <Box data-testid="datalake-config-history-section">
      <Typography level="title-sm" sx={{ mb: 1 }}>
        Recent configuration changes
      </Typography>

      {isLoading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 2 }} data-testid="datalake-config-history-loading">
          <CircularProgress size="sm" />
        </Box>
      ) : error ? (
        <Alert color="danger" size="sm" data-testid="datalake-config-history-error">
          Could not load this data lake&apos;s configuration history. Try again shortly.
        </Alert>
      ) : !view || view.entries.length === 0 ? (
        // Worded for the case that will be COMMON for a while: auditing started when this feature
        // shipped, so a long-lived lake legitimately shows nothing. "No changes recorded" would read
        // as "nothing has ever changed", which for such a lake is simply false.
        <Typography level="body-sm" textColor="text.tertiary" data-testid="datalake-config-history-empty">
          No configuration changes have been recorded for this data lake yet. Changes are recorded from the point
          auditing was enabled, so edits made before then do not appear here.
        </Typography>
      ) : (
        <Stack gap={1}>
          <Sheet variant="outlined" sx={{ borderRadius: 'sm', overflow: 'auto' }}>
            <Table size="sm" stickyHeader data-testid="datalake-config-history-table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Who</th>
                  <th>Authorized as</th>
                  <th>What changed</th>
                  <th aria-label="Undo" />
                </tr>
              </thead>
              <tbody>
                {view.entries.map(entry => (
                  <ChangeRow key={entry.eventId} entry={entry} userNames={view.userNames} undo={undo} />
                ))}
              </tbody>
            </Table>
          </Sheet>
          <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-config-history-file-footnote">
            File additions and removals are kept for {LAKE_MEMBERSHIP_CHANGE_AUDIT_RETENTION_DAYS} days. Older file
            changes are not shown.
          </Typography>
          {view.truncated && (
            <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-config-history-truncated">
              {view.windowStartsAt ? `Complete back to ${fmtDate(view.windowStartsAt)}. ` : ''}Some earlier changes are
              not shown.
            </Typography>
          )}
        </Stack>
      )}
    </Box>
  );
}
