import { useMemo } from 'react';
import { Box, Typography, useTheme } from '@mui/joy';
import { useMediaQuery } from '@mui/system';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { ExploreUsage, ExploreUsageWeek } from '@client/app/utils/analyticsExplore';
import type { AnalyticsStat } from '@client/app/utils/analyticsOverview';
import { DataTable, type DataColumn } from '../shared';
import { AnalyticsSection } from './AnalyticsSection';
import { AnalyticsTermHelp } from '../EventMetrics/components/AnalyticsTermHelp';
import { formatCount, formatDayLabel } from './analyticsFormat';

const HELP = 'How people use the Explore gallery. Opening your own page is not counted. Search text is never stored.';

type Props = {
  data: ExploreUsage | undefined;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onShowDefaultRange?: () => void;
};

type Measure = {
  id: string;
  label: string;
  stat: AnalyticsStat;
  unit: 'count' | 'percent';
  detail?: string;
  /** The number the whole section is about. */
  main?: boolean;
};

const peopleOf = (count: number) => `${formatCount(count)} ${count === 1 ? 'person' : 'people'}`;
const formatValue = (value: number | null, unit: Measure['unit']) =>
  value === null || unit === 'count' ? formatCount(value) : `${Math.round(value)}%`;

/** "+31%" for counts, "+4 pts" for shares; "-" when there is nothing to compare or the previous count was 0. */
function formatChange({ value, previous }: AnalyticsStat, unit: Measure['unit']): string {
  if (value === null || previous === null) return '-';
  if (unit === 'count' && previous === 0) return value === 0 ? '0%' : '-';
  // Shares show rounded, so their change is the difference of the two numbers on screen.
  const delta =
    unit === 'percent' ? Math.round(value) - Math.round(previous) : Math.round(((value - previous) / previous) * 100);
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
  return `${sign}${Math.abs(delta)}${unit === 'percent' ? ' pts' : '%'}`;
}

function captionOf({ value, previous }: AnalyticsStat): string {
  const bars = 'Bars are ISO weeks (Monday, UTC).';
  if (value === null) return bars;
  const lead = `${peopleOf(value)} opened someone else's page from Explore`;
  if (previous === null) return `${lead}. ${bars}`;
  const comparison =
    value === previous ? 'the same as before' : `${value > previous ? 'up' : 'down'} from ${formatCount(previous)}`;
  return `${lead}, ${comparison}. ${bars}`;
}

function measuresOf({ signedIn }: ExploreUsage): Measure[] {
  const { openedWithin7Days, pagesAdded, pagesRemoved } = signedIn;
  const { tooNew } = openedWithin7Days;
  const byOwners = (owners: number) => (owners > 0 ? `By ${peopleOf(owners)}` : undefined);
  return [
    { id: 'visitors', label: 'People who visited Explore', stat: signedIn.visitors, unit: 'count' },
    {
      id: 'openers',
      label: "People who opened someone else's page",
      stat: signedIn.openers,
      unit: 'count',
      main: true,
    },
    {
      id: 'cameBack',
      label: 'Came back the next week',
      stat: signedIn.cameBack,
      unit: 'percent',
      detail: signedIn.cameBack.hasFullWeeks ? undefined : 'Needs two full weeks',
    },
    {
      id: 'pagesAdded',
      label: 'Pages added to Explore',
      stat: pagesAdded,
      unit: 'count',
      detail: byOwners(pagesAdded.owners),
    },
    {
      id: 'pagesRemoved',
      label: 'Pages removed from Explore',
      stat: pagesRemoved,
      unit: 'count',
      detail: byOwners(pagesRemoved.owners),
    },
    {
      id: 'openedWithin7Days',
      label: 'New pages opened within 7 days',
      stat: openedWithin7Days,
      unit: 'percent',
      detail:
        tooNew > 0 ? `${formatCount(tooNew)} ${tooNew === 1 ? 'page is' : 'pages are'} too new to judge` : undefined,
    },
    { id: 'emptySearches', label: 'Searches with no results', stat: signedIn.emptySearches, unit: 'percent' },
    {
      id: 'suggestionsShown',
      label: 'People shown a "Ready to share?" suggestion',
      stat: signedIn.suggestions.shown,
      unit: 'count',
    },
    {
      id: 'suggestionsReviewed',
      label: 'People who opened a suggestion to review it',
      stat: signedIn.suggestions.reviewed,
      unit: 'count',
    },
    {
      id: 'suggestionsPublished',
      label: 'Suggested artifacts published',
      stat: signedIn.suggestions.published,
      unit: 'count',
    },
    { id: 'suggestionsDismissed', label: 'Suggestions dismissed', stat: signedIn.suggestions.dismissed, unit: 'count' },
  ];
}

const signedOutMeasuresOf = ({ signedOut }: ExploreUsage): Measure[] => [
  { id: 'visits', label: 'Visits', stat: signedOut.visits, unit: 'count' },
  { id: 'pageOpens', label: 'Page opens', stat: signedOut.pageOpens, unit: 'count' },
  { id: 'signUpClicks', label: 'Sign up clicks', stat: signedOut.signUpClicks, unit: 'count' },
];

/** Signed-in and signed-out counting began on different days, so each table names its own. */
function RecordingStarted({
  period,
  testId,
}: {
  period: Pick<ExploreUsage, 'recordingStarted' | 'reachesBeforeRecording'>;
  testId: string;
}) {
  const { recordingStarted, reachesBeforeRecording } = period;
  if (!recordingStarted || !reachesBeforeRecording) return null;
  return (
    <Typography level="body-xs" sx={{ color: 'admin.inkMuted', mt: 1 }} data-testid={testId}>
      {`Recording started ${formatDayLabel(recordingStarted)}, ${recordingStarted.slice(0, 4)}. Earlier days are not counted.`}
    </Typography>
  );
}

const subheadingSx = { color: 'admin.ink', mt: 2.5, mb: 1 } as const;

/** Weekly people who opened someone else's page from Explore, and the measures around that number. */
export function ExploreSection({ data, loading, error, onRetry, onShowDefaultRange }: Props) {
  const theme = useTheme();
  const admin = theme.palette.admin;
  // Four columns do not fit a phone, and the numbers matter more than the period they compare with.
  const isPhone = useMediaQuery(theme.breakpoints.down('sm'));
  const weeks = useMemo(
    () => (data?.weeks ?? []).map(week => ({ ...week, label: formatDayLabel(week.start, 'week') })),
    [data]
  );
  const caption = data ? captionOf(data.signedIn.openers) : undefined;
  const axisTick = { fontSize: 12, fill: admin.inkMuted };

  const chart = (
    <Box
      role="img"
      aria-label={`Bar chart of people who opened someone else's page from Explore, per week. ${caption ?? ''}`}
      data-testid="analytics-explore-chart"
    >
      <ResponsiveContainer width="100%" height={260}>
        <BarChart data={weeks} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap={1}>
          <CartesianGrid vertical={false} stroke={admin.border} />
          <XAxis dataKey="label" tick={axisTick} minTickGap={24} tickLine={false} />
          <YAxis tick={axisTick} width={40} allowDecimals={false} axisLine={false} tickLine={false} />
          <Tooltip cursor={{ fill: admin.hover }} content={<ExploreWeekTooltip />} />
          <Bar dataKey="people" name="People" fill={admin.accent} maxBarSize={96} isAnimationActive={false}>
            {weeks.map(week => (
              <Cell
                key={week.start}
                data-testid={`analytics-explore-${week.start}-bar`}
                fill={admin.accent}
                fillOpacity={week.partial ? 0.45 : 1}
                stroke={week.partial ? admin.accent : admin.surface}
                strokeDasharray={week.partial ? '3 2' : undefined}
              />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </Box>
  );

  const weekColumns: DataColumn<(typeof weeks)[number]>[] = [
    { id: 'week', label: 'Week of', render: week => `${week.label}${week.partial ? ' (so far)' : ''}` },
    { id: 'people', label: 'People', numeric: true, render: week => formatCount(week.people) },
  ];
  const table = (
    <DataTable
      rows={weeks}
      columns={weekColumns}
      getRowId={week => week.start}
      label="People who opened someone else's page from Explore, per week"
      onRetry={onRetry}
      pagination={false}
      minWidth="0"
      maxHeight="320px"
      testId="analytics-explore-weeks-table"
    />
  );

  const measureColumns: DataColumn<Measure>[] = [
    {
      id: 'measure',
      label: 'Measure',
      wrap: true,
      render: ({ label, detail, main }) => (
        <>
          <Typography level="body-sm" sx={{ color: 'admin.ink', fontWeight: main ? 600 : undefined }}>
            {label}
          </Typography>
          {detail && (
            <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
              {detail}
            </Typography>
          )}
        </>
      ),
    },
    {
      id: 'value',
      label: 'This period',
      numeric: true,
      width: isPhone ? '6.5rem' : '8rem',
      render: ({ stat, unit, main }) => (
        <Box component="span" sx={{ fontWeight: main ? 600 : undefined }}>
          {formatValue(stat.value, unit)}
        </Box>
      ),
    },
    ...(isPhone
      ? []
      : [
          {
            id: 'previous',
            label: 'Previous',
            numeric: true,
            width: '8rem',
            render: ({ stat, unit }: Measure) => formatValue(stat.previous, unit),
          },
        ]),
    {
      id: 'change',
      label: 'Change',
      numeric: true,
      width: isPhone ? '5.5rem' : '8rem',
      render: ({ stat, unit }) => formatChange(stat, unit),
    },
  ];
  const footer = data && (
    <>
      <Typography level="title-md" component="h4" sx={subheadingSx}>
        Signed in
      </Typography>
      <DataTable
        rows={measuresOf(data)}
        columns={measureColumns}
        getRowId={({ id }) => id}
        label="Signed-in people in Explore"
        onRetry={onRetry}
        pagination={false}
        minWidth="0"
        testId="analytics-explore-signed-in-table"
      />
      <RecordingStarted period={data} testId="analytics-explore-recording-started" />
      <Typography level="title-md" component="h4" sx={subheadingSx}>
        Signed out
      </Typography>
      {data.signedOut.open || data.signedOut.hasTotals ? (
        <>
          <DataTable
            rows={signedOutMeasuresOf(data)}
            columns={measureColumns}
            getRowId={({ id }) => id}
            label="Signed-out visits to Explore"
            onRetry={onRetry}
            pagination={false}
            minWidth="0"
            testId="analytics-explore-signed-out-table"
          />
          <Typography
            level="body-xs"
            sx={{ color: 'admin.inkMuted', mt: 1 }}
            data-testid="analytics-explore-signed-out-note"
          >
            Visits, not people: signed-out visitors are counted but never identified. The Accounts filter does not apply
            here.
          </Typography>
          <RecordingStarted period={data.signedOut} testId="analytics-explore-signed-out-recording-started" />
        </>
      ) : (
        <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid="analytics-explore-signed-out-off">
          Only signed-in people can open Explore, so there is nothing to count yet.
        </Typography>
      )}
    </>
  );

  return (
    <AnalyticsSection
      title="Explore"
      caption={caption}
      help={<AnalyticsTermHelp term="Explore" description={HELP} testId="analytics-explore-help" />}
      loading={loading}
      error={error}
      errorMessage="Could not load Explore."
      onRetry={onRetry}
      empty={!data?.hasActivity}
      onShowDefaultRange={onShowDefaultRange}
      chart={chart}
      table={table}
      footer={footer}
      testId="analytics-explore"
    />
  );
}

/** Exported for its test: jsdom has no pointer position for recharts to open it with. */
export function ExploreWeekTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: readonly { payload?: ExploreUsageWeek }[];
}) {
  const week = payload?.[0]?.payload;
  if (!active || !week || week.people === null) return null;
  return (
    <Box
      sx={{
        bgcolor: 'admin.surface',
        border: '1px solid',
        borderColor: 'admin.border',
        borderRadius: '8px',
        px: 1.25,
        py: 0.75,
      }}
      data-testid="analytics-explore-tooltip"
    >
      <Typography level="body-xs" sx={{ color: 'admin.ink' }}>
        {`Week of ${formatDayLabel(week.start)}: ${peopleOf(week.people)}${week.partial ? ' so far' : ''}`}
      </Typography>
    </Box>
  );
}
