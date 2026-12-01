import { useMemo } from 'react';
import { Box, Stack, Typography } from '@mui/joy';
import {
  UNKNOWN_COUNTRY,
  type AnalyticsByCountry,
  type AnalyticsCountryMeasure,
  type CountryRow,
} from '@client/app/utils/analyticsByCountry';
import { DataTable, EmptyState, InlineBar, SegmentedControl, type DataColumn } from '../../shared';
import { UpdatingBar } from '../../shared/LoadingState';
import { AnalyticsTermHelp } from '../../EventMetrics/components/AnalyticsTermHelp';
import { AnalyticsSection } from '../AnalyticsSection';
import { formatCount, formatDayLabel, formatPercent } from '../analyticsFormat';
import { CountryMap } from './CountryMap';
import { countryName, formatSignedCount } from './countryFormat';

const MEASURE_OPTIONS = [
  { value: 'active', label: 'Active users' },
  { value: 'signups', label: 'New signups' },
] as const satisfies readonly { value: AnalyticsCountryMeasure; label: string }[];

const measureLabel = (measure: AnalyticsCountryMeasure) =>
  MEASURE_OPTIONS.find(option => option.value === measure)?.label ?? measure;

const HELP =
  "A user's country is where they last signed in during the past 90 days, else where they signed up. Active users splits the 28-day MAU behind the Active users (MAU) tile; new signups add up the range's complete days, like the New signups tile. External accounts only.";

type ByCountrySectionProps = {
  data: AnalyticsByCountry | undefined;
  loading: boolean;
  error: boolean;
  updating?: boolean;
  measure: AnalyticsCountryMeasure;
  onMeasureChange: (measure: AnalyticsCountryMeasure) => void;
  onRetry: () => void;
  onShowDefaultRange?: () => void;
};

function columnsFor(measure: AnalyticsCountryMeasure, maxShare: number): DataColumn<CountryRow>[] {
  return [
    {
      id: 'country',
      label: 'Country',
      sortValue: row => countryName(row.country),
      render: row =>
        row.country === UNKNOWN_COUNTRY ? (
          <Typography component="span" sx={{ color: 'admin.inkMuted' }}>
            Unknown
          </Typography>
        ) : (
          countryName(row.country)
        ),
    },
    {
      id: 'value',
      label: measureLabel(measure),
      numeric: true,
      width: '8rem',
      sortValue: row => row.value,
      render: row => formatCount(row.value),
    },
    {
      id: 'change',
      label: 'Change',
      numeric: true,
      width: '7rem',
      sortValue: row => (row.previous === null ? Number.NEGATIVE_INFINITY : row.value - row.previous),
      render: row => formatSignedCount(row.previous === null ? null : row.value - row.previous),
    },
    {
      id: 'share',
      label: 'Share of total',
      numeric: true,
      width: '9rem',
      sortValue: row => row.share ?? 0,
      render: row => (
        <Stack direction="row" gap={1} alignItems="center" justifyContent="flex-end">
          {formatPercent(row.share)}
          <InlineBar value={row.share ?? 0} max={maxShare} />
        </Stack>
      ),
    },
  ];
}

function captionFor(data: AnalyticsByCountry): string | undefined {
  if (data.total === null || data.total === 0) return undefined;
  const top = data.countries[0];
  const unknownShare = formatPercent(data.unknown.share);
  const scope = data.measure === 'active' && data.asOfDay ? ` (28 days to ${formatDayLabel(data.asOfDay)})` : ' (UTC)';
  if (!top)
    return `No known country for ${formatCount(data.total)} ${measureLabel(data.measure).toLowerCase()}${scope}.`;
  return `${countryName(top.country)} leads with ${formatPercent(top.share)} of ${formatCount(data.total)} ${measureLabel(data.measure).toLowerCase()}${scope}; ${unknownShare} unknown.`;
}

/**
 * Analytics "By country": a measure switch, a choropleth and a sortable table that always carries the
 * Unknown row. Totals reconcile with the overview tiles (server/analytics/analyticsByCountry.ts).
 */
export function ByCountrySection({
  data,
  loading,
  error,
  updating = false,
  measure,
  onMeasureChange,
  onRetry,
  onShowDefaultRange,
}: ByCountrySectionProps) {
  const rows = useMemo(() => (data && data.total !== null ? [...data.countries, data.unknown] : []), [data]);
  const values = useMemo(
    () => Object.fromEntries((data?.countries ?? []).map(row => [row.country, row.value])),
    [data]
  );
  const maxValue = Math.max(0, ...(data?.countries ?? []).map(row => row.value));
  const maxShare = Math.max(0, ...rows.map(row => row.share ?? 0));
  const label = `${measureLabel(measure)} by country`;

  const control = (
    <SegmentedControl
      options={MEASURE_OPTIONS}
      value={measure}
      onChange={onMeasureChange}
      aria-label="Measure"
      data-testid="analytics-by-country-measure"
    />
  );

  const body =
    data && data.total === null ? (
      <EmptyState
        title="No country counts for this range yet"
        description="Country counts come from the nightly rollup. Days rolled up before they existed stay blank until the backfill re-runs them."
        action={null}
      />
    ) : (
      <Stack gap={2}>
        <UpdatingBar active={updating} testId="analytics-by-country-updating" />
        <Box
          sx={{
            display: 'grid',
            gap: 2,
            alignItems: 'start',
            gridTemplateColumns: { xs: 'minmax(0, 1fr)', xl: 'repeat(2, minmax(0, 1fr))' },
          }}
        >
          {/* Past this width the map only grows taller, pushing the table off screen. */}
          <Box sx={{ width: '100%', maxWidth: 720, mx: 'auto' }}>
            <CountryMap
              values={values}
              max={maxValue}
              label={label}
              formatValue={formatCount}
              testId="analytics-by-country-map"
            />
          </Box>
          <DataTable
            rows={rows}
            columns={columnsFor(measure, maxShare)}
            getRowId={row => row.country}
            rowTestId={row => `analytics-by-country-row-${row.country}`}
            label={label}
            onRetry={onRetry}
            pagination={false}
            maxHeight="28rem"
            testId="analytics-by-country-table"
          />
        </Box>
        {data && data.missingDays.length > 0 && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }} data-testid="analytics-by-country-missing">
            {`${data.missingDays.length} day${data.missingDays.length === 1 ? '' : 's'} in this range ${data.missingDays.length === 1 ? 'has' : 'have'} no country counts yet, so the split cannot be shown in full.`}
          </Typography>
        )}
      </Stack>
    );

  return (
    <AnalyticsSection
      title="By country"
      caption={data ? captionFor(data) : undefined}
      help={<AnalyticsTermHelp term="By country" description={HELP} testId="analytics-by-country-help" />}
      action={control}
      loading={loading}
      error={error}
      onRetry={onRetry}
      empty={!!data && data.total === 0}
      onShowDefaultRange={onShowDefaultRange}
      chart={body}
      testId="analytics-by-country"
    />
  );
}
