import { useState } from 'react';
import {
  Button,
  Checkbox,
  FormControl,
  FormLabel,
  Input,
  MenuItem,
  Option,
  Select,
  Stack,
  Textarea,
  Typography,
} from '@mui/joy';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  FEATURE_OPERATION_CLIENTS,
  FEATURE_RELEASE_KINDS,
  FEATURE_RELEASE_NOTE_MAX,
  FEATURE_RELEASE_PLANS,
  type FeatureReleaseKind,
  type FeatureReleasePlans,
} from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { getErrorMessage } from '@client/app/utils/error';
import { yesterdayUtc } from '@client/app/utils/dateUtils';
import {
  releaseComparisonEnd,
  type AdoptionEligibility,
  type AdoptionFeature,
  type AdoptionRelease,
  type AdoptionReleaseEntry,
  type FeatureAdoptionQuery,
} from '@client/app/utils/featureAdoption';
import {
  ActionDialog,
  ADMIN_REASON_PRESETS,
  AdminPermissionAction,
  DataTable,
  RowActionsMenu,
  useMissingAdminPermission,
} from '../shared';

const KIND_LABELS: Record<FeatureReleaseKind, string> = {
  launch: 'Launch',
  rollout: 'Rollout',
  change: 'Eligibility change',
  withdrawn: 'Withdrawn',
};
const PLAN_LABELS: Record<FeatureReleasePlans, string> = {
  everyone: 'All plans',
  paid: 'Paid plans',
  admins: 'Admins only',
  unknown: 'Plan eligibility unknown',
};

const clientsLabel = (clients: readonly string[]) => (clients.length === 0 ? 'All clients' : clients.join(', '));

export function eligibilityLabel(eligibility: AdoptionEligibility | null): string {
  if (!eligibility) return 'Unknown (no release history)';
  if (!eligibility.available) return 'Not available';
  return `${clientsLabel(eligibility.clients)}; ${PLAN_LABELS[eligibility.plans]}`;
}

export const MATURITY_LABELS: Record<AdoptionRelease['maturity'], string> = {
  unknown: 'Launch unknown',
  immature: 'Immature',
  eligibility_changed: 'Eligibility changed',
  mature: 'Mature',
};

function PeriodLine({ title, period }: { title: string; period: AdoptionRelease['current'] }) {
  return (
    <Typography level="body-sm" data-testid={`adoption-eligibility-${title.toLowerCase()}`}>
      {title}: {eligibilityLabel(period.eligibility)}
      {period.changedWithin ? '; eligibility changed during the period' : ''}. Eligible population:{' '}
      {period.eligiblePopulation ?? 'unavailable'}
      {period.eligiblePopulation !== null ? ' active users in this audience' : ''}.
    </Typography>
  );
}

type Draft = {
  kind: FeatureReleaseKind;
  effectiveDay: string;
  clients: string[];
  plans: FeatureReleasePlans;
  note: string;
};

const emptyDraft = (): Draft => ({
  kind: 'launch',
  effectiveDay: yesterdayUtc(),
  clients: [],
  plans: 'everyone',
  note: '',
});

/**
 * Launch and eligibility history for one feature, with the comparison it supports. Entries are recorded by admins
 * who manage settings; the server also enforces that.
 */
export function AdoptionReleases({
  feature,
  query,
  window,
  onCompare,
}: {
  feature: AdoptionFeature;
  query: FeatureAdoptionQuery;
  window: { from: string; to: string };
  onCompare: (end: string) => void;
}) {
  const release = feature.release;
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [removing, setRemoving] = useState<AdoptionReleaseEntry | null>(null);
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['feature-adoption'] });
  const record = useMutation({
    mutationFn: async (reason: string) =>
      api.post('/api/admin/analytics/feature-releases', { feature: feature.feature, ...draft, reason }),
    onSuccess: async () => {
      toast.success('Release entry recorded');
      setAdding(false);
      setDraft(emptyDraft());
      await invalidate();
    },
    onError: error => toast.error(getErrorMessage(error)),
  });
  const remove = useMutation({
    mutationFn: async ({ id, reason }: { id: string; reason: string }) =>
      api.delete(`/api/admin/analytics/feature-releases/${id}`, { data: { reason } }),
    onSuccess: async () => {
      toast.success('Release entry removed');
      setRemoving(null);
      await invalidate();
    },
    onError: error => toast.error(getErrorMessage(error)),
  });
  const missingManage = useMissingAdminPermission('settings:manage');
  const today = new Date().toISOString().slice(0, 10);
  const comparing = release.history.find(entry => entry.effectiveDay === window.from);
  const draftBlocked =
    draft.note.trim() === ''
      ? 'Describe the release in a few words.'
      : !/^\d{4}-\d{2}-\d{2}$/.test(draft.effectiveDay)
        ? 'Pick the day the entry takes effect.'
        : null;
  return (
    <Stack gap={1} data-testid="adoption-releases">
      <Stack direction="row" gap={1} alignItems="center" flexWrap="wrap">
        <Typography level="title-sm">Launch and eligibility</Typography>
        <AdminPermissionAction requirement="settings:manage">
          {disabled => (
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              disabled={disabled}
              onClick={() => setAdding(true)}
              data-testid="adoption-release-add-btn"
            >
              Record release entry
            </Button>
          )}
        </AdminPermissionAction>
      </Stack>
      <Typography level="body-sm" data-testid="adoption-maturity">
        {release.launchedOn ? `Launched ${release.launchedOn}. ` : 'No launch recorded. '}
        Comparison: {MATURITY_LABELS[release.maturity]}.{' '}
        {release.maturity === 'immature'
          ? 'The previous period starts before launch, so it is not comparable.'
          : release.maturity === 'eligibility_changed'
            ? 'Eligibility changed inside the compared periods, so they cover different populations.'
            : release.maturity === 'unknown'
              ? 'Without a launch entry, an empty period may mean unavailable rather than unused.'
              : ''}
      </Typography>
      <PeriodLine title="Current" period={release.current} />
      <PeriodLine title="Previous" period={release.previous} />
      {comparing && (
        <Typography level="body-sm" data-testid="adoption-release-comparison">
          Comparing {query.days} complete days before and after the {KIND_LABELS[comparing.kind].toLowerCase()} on{' '}
          {comparing.effectiveDay}. This is an observation over equal windows, not proof the release caused the change.
        </Typography>
      )}
      <DataTable<AdoptionReleaseEntry>
        rows={release.history}
        getRowId={row => row.id}
        label={`${feature.label} release history`}
        testId="adoption-release-history"
        onRetry={() => void invalidate()}
        pagination={false}
        empty="No release history recorded. Launch date, eligibility and population are unknown."
        columns={[
          { id: 'day', label: 'Effective (UTC)', width: '8.5rem', render: row => row.effectiveDay },
          { id: 'kind', label: 'Entry', render: row => KIND_LABELS[row.kind] },
          { id: 'clients', label: 'Clients', render: row => clientsLabel(row.clients) },
          { id: 'plans', label: 'Plans', render: row => PLAN_LABELS[row.plans] },
          { id: 'note', label: 'Note', wrap: true, render: row => row.note },
        ]}
        rowActions={row => {
          const end = releaseComparisonEnd(row.effectiveDay, query.days);
          const complete = end < today;
          return (
            <RowActionsMenu
              ariaLabel={`Actions for the ${row.effectiveDay} entry`}
              testId={`adoption-release-actions-${row.id}`}
            >
              <MenuItem
                disabled={!complete}
                onClick={() => onCompare(end)}
                data-testid={`adoption-release-compare-${row.id}`}
              >
                {complete ? 'Compare before and after' : `Comparable after ${end}`}
              </MenuItem>
              <MenuItem
                disabled={!!missingManage}
                title={missingManage ?? undefined}
                onClick={() => setRemoving(row)}
                data-testid={`adoption-release-remove-${row.id}`}
              >
                Remove entry
              </MenuItem>
            </RowActionsMenu>
          );
        }}
      />
      <ActionDialog
        open={adding}
        onClose={() => setAdding(false)}
        title="Record release entry"
        description={`Sets ${feature.label} availability and eligibility from the effective day until the next entry.`}
        reasonPresets={ADMIN_REASON_PRESETS.featureReleaseRecord}
        confirmLabel="Record entry"
        onConfirm={reason => record.mutateAsync(reason).then(() => undefined)}
        blockedReason={draftBlocked}
        pending={record.isPending}
        data-testid="adoption-release-dialog"
      >
        <Stack gap={1.5}>
          <FormControl>
            <FormLabel>Entry</FormLabel>
            <Select
              value={draft.kind}
              onChange={(_, kind) => kind && setDraft({ ...draft, kind })}
              data-testid="adoption-release-kind-select"
            >
              {FEATURE_RELEASE_KINDS.map(kind => (
                <Option key={kind} value={kind}>
                  {KIND_LABELS[kind]}
                </Option>
              ))}
            </Select>
          </FormControl>
          <FormControl>
            <FormLabel>Effective day (UTC)</FormLabel>
            <Input
              type="date"
              value={draft.effectiveDay}
              onChange={event => setDraft({ ...draft, effectiveDay: event.target.value })}
              slotProps={{ input: { 'data-testid': 'adoption-release-day-input' } }}
            />
          </FormControl>
          <FormControl>
            <FormLabel>Clients (none checked means every client)</FormLabel>
            <Stack direction="row" gap={1.5} flexWrap="wrap">
              {FEATURE_OPERATION_CLIENTS.map(client => (
                <Checkbox
                  key={client}
                  label={client}
                  checked={draft.clients.includes(client)}
                  onChange={event =>
                    setDraft({
                      ...draft,
                      clients: event.target.checked
                        ? [...draft.clients, client]
                        : draft.clients.filter(other => other !== client),
                    })
                  }
                  slotProps={{ input: { 'data-testid': `adoption-release-client-${client}-checkbox` } }}
                />
              ))}
            </Stack>
          </FormControl>
          <FormControl>
            <FormLabel>Plans</FormLabel>
            <Select
              value={draft.plans}
              onChange={(_, plans) => plans && setDraft({ ...draft, plans })}
              data-testid="adoption-release-plans-select"
            >
              {FEATURE_RELEASE_PLANS.map(plans => (
                <Option key={plans} value={plans}>
                  {PLAN_LABELS[plans]}
                </Option>
              ))}
            </Select>
          </FormControl>
          <FormControl>
            <FormLabel>Note</FormLabel>
            <Textarea
              minRows={2}
              value={draft.note}
              onChange={event => setDraft({ ...draft, note: event.target.value.slice(0, FEATURE_RELEASE_NOTE_MAX) })}
              slotProps={{ textarea: { 'data-testid': 'adoption-release-note-input' } }}
            />
          </FormControl>
        </Stack>
      </ActionDialog>
      <ActionDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title="Remove release entry"
        description={
          removing &&
          `Removes the ${KIND_LABELS[removing.kind].toLowerCase()} entry effective ${removing.effectiveDay}. The audit log keeps what it said.`
        }
        reasonPresets={ADMIN_REASON_PRESETS.featureReleaseRemove}
        confirmLabel="Remove entry"
        tone="danger"
        onConfirm={reason =>
          removing ? remove.mutateAsync({ id: removing.id, reason }).then(() => undefined) : undefined
        }
        pending={remove.isPending}
        data-testid="adoption-release-remove-dialog"
      />
    </Stack>
  );
}
