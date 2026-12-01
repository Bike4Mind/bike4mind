import { Button, Stack, Typography } from '@mui/joy';
import { useQuery } from '@tanstack/react-query';
import { api } from '@client/app/contexts/ApiContext';
import { OptionalDateInput } from '@client/app/components/common/OptionalDateInput';
import { yesterdayUtc } from '@client/app/utils/dateUtils';
import {
  ADOPTION_CLIENTS,
  adoptionQueryParams,
  featureAdoptionQuerySchema,
  featureAdoptionResponseSchema,
  type AdoptionFeature,
  type AdoptionOutcomeCounts,
} from '@client/app/utils/featureAdoption';
import {
  DataTable,
  EmptyState,
  ErrorState,
  FilterChip,
  LoadingState,
  SegmentedControl,
  UpdatingBar,
  useAdminListUrlState,
} from '../shared';
import { ADMIN_REGION_GAP } from '../shared/adminStyles';
import { EVENTS_SEARCH_KEYS } from './eventsTabSearch';
import { AdoptionReceipts } from './AdoptionReceipts';
import { AdoptionReleases, MATURITY_LABELS } from './AdoptionReleases';

const ratio = (numerator: number, denominator: number) => `${numerator} / ${denominator}`;

function attemptRate(counts: AdoptionOutcomeCounts | null): string {
  if (!counts) return 'Unavailable';
  return counts.attempted === 0 ? '0 attempts' : ratio(counts.succeeded, counts.attempted);
}

function OutcomeSummary({ title, counts }: { title: string; counts: AdoptionOutcomeCounts | null }) {
  return (
    <Typography level="body-sm" data-testid={`adoption-outcomes-${title.toLowerCase()}`}>
      {title}:{' '}
      {counts
        ? `${counts.attempted} attempted by ${counts.users} ${counts.users === 1 ? 'user' : 'users'}; ` +
          `${counts.succeeded} succeeded, ${counts.failed} failed, ${counts.stopped} stopped by the user, ` +
          `${counts.unresolved} unresolved.` +
          (counts.failureReasons.length > 0
            ? ` Failure reasons: ${counts.failureReasons.map(row => `${row.reason} (${row.operations})`).join(', ')}.`
            : '')
        : 'Unavailable: attempt recording did not cover this whole period.'}
    </Typography>
  );
}

export function AdoptionView() {
  const [state, update] = useAdminListUrlState(EVENTS_SEARCH_KEYS);
  const filters = state.filters;
  const patch = (next: Record<string, string>) => update({ filters: { ...filters, ...next } });
  const parsed = featureAdoptionQuerySchema.safeParse({
    accounts: filters.accounts || undefined,
    client: filters.client || undefined,
    days: filters.days || undefined,
    end: filters.end || undefined,
  });
  const params = parsed.success ? adoptionQueryParams(parsed.data) : '';
  const query = useQuery({
    queryKey: ['feature-adoption', params],
    enabled: parsed.success,
    queryFn: async () =>
      featureAdoptionResponseSchema.parse((await api.get(`/api/admin/analytics/feature-adoption?${params}`)).data),
    staleTime: 60_000,
  });
  const refresh = () => {
    void query.refetch();
  };
  const data = query.data;
  const selected = data?.features.find(row => row.feature === filters.feature);
  const exportData = () => {
    if (!data) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `feature-adoption-${data.query.accounts}-${data.query.client}-${data.window.to}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <Stack gap={ADMIN_REGION_GAP} data-testid="feature-adoption-view">
      <Stack direction="row" gap={1} flexWrap="wrap" alignItems="center">
        <SegmentedControl
          options={[
            { value: 'external', label: 'External' },
            { value: 'internal', label: 'Internal' },
            { value: 'all', label: 'Everyone' },
          ]}
          value={filters.accounts || 'external'}
          onChange={accounts => patch({ accounts })}
          aria-label="Adoption audience"
          data-testid="adoption-audience"
        />
        <FilterChip
          id="adoption-days"
          label="Period"
          value={filters.days || '7'}
          options={[7, 28, 90].map(days => ({ value: String(days), label: `${days} complete days` }))}
          onChange={days => patch({ days: days || '7' })}
        />
        <FilterChip
          id="adoption-client"
          label="Client"
          value={filters.client || 'all'}
          options={ADOPTION_CLIENTS.map(client => ({
            value: client,
            label: client === 'all' ? 'All clients' : client === 'unknown' ? 'Unknown / mixed' : client,
          }))}
          onChange={client => patch({ client: client || 'all' })}
        />
        <OptionalDateInput
          size="sm"
          value={filters.end || ''}
          onChange={end => patch({ end })}
          emptyLabel="Through yesterday"
          setLabel="Set last day"
          clearLabel="Use yesterday as the last day"
          initialDate={yesterdayUtc}
          max={yesterdayUtc()}
          aria-label="Last complete UTC day (blank means yesterday)"
          testId="adoption-end"
        />
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          onClick={refresh}
          disabled={!parsed.success}
          loading={query.isFetching}
          data-testid="adoption-refresh"
        >
          Refresh
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          onClick={exportData}
          disabled={!data || query.isFetching || query.isError || !parsed.success}
          data-testid="adoption-export"
        >
          Export observations (JSON)
        </Button>
      </Stack>
      <Typography level="body-sm">
        Observed successful use, not total product adoption. Launch date, rollout/plan eligibility and eligible
        population come from the recorded release history and are unknown where none is recorded. Discovery is not
        measured. No release-effect or demand verdict is supported.
      </Typography>
      <Typography level="body-sm">
        Successful users and operations come from the usage ledger: one operation per feature, user and request ID,
        retries share that key, tool/background features and worker runs are excluded, and missing or mixed client
        attribution stays unknown. Attempts and outcomes come from operation telemetry recorded at admission (one per
        turn or image request, retries included) and are shown only for periods it fully covers; before that they are
        unavailable, never zero. Audience uses current Analytics account classification and account-access exclusions.
      </Typography>
      {!parsed.success ? (
        <ErrorState
          message="Invalid adoption filters. Choose a supported audience, client, period and date."
          onRetry={() => patch({ accounts: '', client: '', days: '', end: '' })}
        />
      ) : query.isPending ? (
        <LoadingState label="Loading feature adoption" />
      ) : query.isError ? (
        <ErrorState
          message={query.error instanceof Error ? query.error.message : 'Feature adoption failed to load.'}
          onRetry={refresh}
        />
      ) : (
        data && (
          <>
            <UpdatingBar active={query.isFetching} testId="adoption-updating" />
            {data.features.every(feature => feature.users.length === 0) && (
              <EmptyState
                action={
                  <Button
                    size="sm"
                    variant="outlined"
                    color="neutral"
                    onClick={refresh}
                    data-testid="adoption-empty-refresh"
                  >
                    Refresh observations
                  </Button>
                }
                title="No recorded successful operations in either period"
                description="Coverage is unknown. This does not establish that these features were available or unused."
              />
            )}
            <Typography level="body-sm" data-testid="adoption-window">
              Complete UTC days: {data.window.from} to {data.window.to}; previous: {data.window.previousFrom} to{' '}
              {data.window.previousTo}. Comparisons are observations over equal windows, not signup-cohort retention.
              Comparison maturity comes from each feature&apos;s release history. No previous records means unavailable,
              not zero. Counts are not population rates.
              {data.populationOverBudget &&
                ' Eligible populations are unavailable: too many active users to classify for this period.'}
            </Typography>
            <DataTable<AdoptionFeature>
              rows={data.features}
              getRowId={row => row.feature}
              label="Feature adoption"
              onRetry={refresh}
              testId="adoption-table"
              pagination={false}
              rowTestId={row => `adoption-row-${row.feature}`}
              onRowActivate={row => patch({ feature: row.feature })}
              columns={[
                {
                  id: 'feature',
                  label: 'Feature',
                  render: row => (
                    <Button
                      variant="plain"
                      color="neutral"
                      size="sm"
                      data-testid={`adoption-detail-${row.feature}`}
                      onClick={() => patch({ feature: row.feature })}
                    >
                      {row.label}
                    </Button>
                  ),
                },
                {
                  id: 'users',
                  label: 'Successful users (observed)',
                  numeric: true,
                  render: row => row.successfulUsers,
                },
                {
                  id: 'previous',
                  label: 'Previous users (observed)',
                  numeric: true,
                  render: row => row.previousUsers ?? 'Unavailable',
                },
                {
                  id: 'change',
                  label: 'User change',
                  numeric: true,
                  render: row =>
                    row.userChange === null ? 'Unavailable' : `${row.userChange > 0 ? '+' : ''}${row.userChange}`,
                },
                {
                  id: 'operations',
                  label: 'Successful operations',
                  numeric: true,
                  render: row => row.successfulOperations,
                },
                {
                  id: 'repeat',
                  label: 'Returned / previous users',
                  render: row =>
                    row.repeatDenominator === null ? 'Unavailable' : `${row.repeatUsers} / ${row.repeatDenominator}`,
                },
                {
                  id: 'attempts',
                  label: 'Recorded attempts',
                  numeric: true,
                  render: row => row.outcomes.current?.attempted ?? 'Unavailable',
                },
                {
                  id: 'succeeded',
                  label: 'Succeeded / attempted',
                  render: row => attemptRate(row.outcomes.current),
                },
                {
                  id: 'maturity',
                  label: 'Comparison',
                  render: row =>
                    row.release.current.eligibility && !row.release.current.eligibility.available
                      ? 'Not available'
                      : MATURITY_LABELS[row.release.maturity],
                },
              ]}
            />
            {selected && (
              <Stack gap={1} data-testid="adoption-detail">
                <Typography level="title-md">{selected.label}: user contributions</Typography>
                <Typography level="body-sm">
                  Returned means the same person successfully used this feature in both complete periods, not multiple
                  events in one session. Small cohorts are shown as counts. Attempt recording began{' '}
                  {selected.outcomes.coverageSince
                    ? `${selected.outcomes.coverageSince.slice(0, 16).replace('T', ' ')} UTC`
                    : 'never for this feature'}
                  .
                </Typography>
                <OutcomeSummary title="Current" counts={selected.outcomes.current} />
                <OutcomeSummary title="Previous" counts={selected.outcomes.previous} />
                {parsed.success && (
                  <AdoptionReleases
                    feature={selected}
                    query={parsed.data}
                    window={data.window}
                    onCompare={end => patch({ end })}
                  />
                )}
                <Button
                  size="sm"
                  variant="plain"
                  color="neutral"
                  onClick={() => patch({ feature: '', user: '' })}
                  data-testid="adoption-close-detail"
                >
                  Close detail
                </Button>
                <DataTable
                  rows={selected.users}
                  getRowId={row => row.userId}
                  label={`${selected.label} users`}
                  onRetry={refresh}
                  pageResetKey={`${params}-${selected.feature}`}
                  testId="adoption-users"
                  onRowActivate={row => patch({ user: row.userId })}
                  activeRowId={filters.user || undefined}
                  columns={[
                    { id: 'user', label: 'User ID', render: row => row.userId },
                    { id: 'current', label: 'Successful operations', numeric: true, render: row => row.operations },
                    {
                      id: 'previous',
                      label: 'Previous operations (observed)',
                      numeric: true,
                      render: row => row.previousOperations,
                    },
                    {
                      id: 'returned',
                      label: 'Returned',
                      render: row => (row.operations > 0 && row.previousOperations > 0 ? 'Yes' : 'No'),
                    },
                    {
                      id: 'attempts',
                      label: 'Recorded attempts',
                      numeric: true,
                      render: row => (selected.outcomes.current ? row.attempts : 'Unavailable'),
                    },
                    {
                      id: 'attemptSuccesses',
                      label: 'Recorded successes',
                      numeric: true,
                      render: row => (selected.outcomes.current ? row.attemptSuccesses : 'Unavailable'),
                    },
                    {
                      id: 'receipts',
                      label: 'Receipts',
                      render: row => (
                        <Button
                          size="sm"
                          variant="plain"
                          color="neutral"
                          data-testid={`adoption-receipts-${row.userId}`}
                          onClick={() => patch({ user: row.userId })}
                        >
                          View
                        </Button>
                      ),
                    },
                  ]}
                />
                {filters.user && parsed.success && (
                  <AdoptionReceipts
                    query={parsed.data}
                    feature={selected.feature}
                    userId={filters.user}
                    onClose={() => patch({ user: '' })}
                  />
                )}
              </Stack>
            )}
          </>
        )
      )}
    </Stack>
  );
}
