import React from 'react';
import { Box, Typography } from '@mui/joy';
import { formatRelativeDate } from './artifactLibraryFormat';

const TREND_DAYS = 7;
const CHART_HEIGHT = 56;
const DAY_MS = 86_400_000;

/** Pads or trims to the last seven days, so a missing or short series still draws seven bars. */
const lastSevenDays = (values: readonly number[] | undefined) => {
  const series = (values ?? []).slice(-TREND_DAYS);
  return [...Array<number>(TREND_DAYS - series.length).fill(0), ...series];
};

/** One-letter weekday of each bar, oldest first, on the UTC days the counts are kept in. */
const weekdayInitials = (now: Date) =>
  Array.from({ length: TREND_DAYS }, (_, index) =>
    new Date(now.getTime() - (TREND_DAYS - 1 - index) * DAY_MS).toLocaleDateString('en-US', {
      weekday: 'narrow',
      timeZone: 'UTC',
    })
  );

function ViewsBarChart({ values, now }: { values: number[]; now: Date }) {
  const max = Math.max(0, ...values);
  const days = weekdayInitials(now);
  return (
    <Box
      role="img"
      aria-label={`Views per day over the last 7 days, oldest first: ${values.join(', ')}`}
      data-testid="artifact-views-chart"
      sx={{ display: 'grid', gridTemplateColumns: `repeat(${TREND_DAYS}, 1fr)`, gap: 0.75, alignItems: 'end' }}
    >
      {values.map((value, index) => (
        <Box key={index} sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.5 }}>
          <Box
            data-testid="artifact-views-bar"
            sx={{
              width: '100%',
              // A zero day keeps a 2px stub on the baseline, so an empty week still reads as a chart.
              height: max > 0 ? Math.max(2, Math.round((value / max) * CHART_HEIGHT)) : 2,
              borderRadius: '3px 3px 0 0',
              bgcolor: value > 0 ? 'success.400' : 'neutral.outlinedBorder',
            }}
          />
          <Typography level="body-xs" textColor="text.tertiary" aria-hidden sx={{ fontSize: 10 }}>
            {days[index]}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}

export type ArtifactViewsPanelProps = {
  viewCount: number;
  viewsLast7Days: readonly number[] | undefined;
  lastViewedAt: string | null | undefined;
  now?: Date;
};

/** The detail side panel's `Last 7 days`: total views, a bar per day, and when it was last viewed. */
export function ArtifactViewsPanel({
  viewCount,
  viewsLast7Days,
  lastViewedAt,
  now = new Date(),
}: ArtifactViewsPanelProps) {
  const series = lastSevenDays(viewsLast7Days);
  const weekTotal = series.reduce((sum, value) => sum + value, 0);
  return (
    <Box component="section" aria-label="Last 7 days" data-testid="artifact-views-panel">
      <PanelHeading>Last 7 days</PanelHeading>
      <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, mb: 1.5 }}>
        <Typography level="h3" data-testid="artifact-page-views">
          {viewCount.toLocaleString()}{' '}
          <Typography component="span" level="body-sm" textColor="text.tertiary" sx={{ ml: 0.5 }}>
            {viewCount === 1 ? 'view' : 'views'}
          </Typography>
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary" sx={{ ml: 'auto' }}>
          {weekTotal.toLocaleString()} in 7 days
        </Typography>
      </Box>
      <ViewsBarChart values={series} now={now} />
      <DetailRow label="Last viewed" testId="artifact-page-last-viewed" sx={{ mt: 1.5 }}>
        {lastViewedAt ? formatRelativeDate(lastViewedAt, now) : viewCount > 0 ? 'Not recorded' : 'Not yet'}
      </DetailRow>
    </Box>
  );
}

/** A side-panel section title (`LAST 7 DAYS`, `DETAILS`, `VERSIONS`). */
export function PanelHeading({ children }: { children: React.ReactNode }) {
  return (
    <Typography
      level="body-xs"
      textColor="text.tertiary"
      sx={{ textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 'lg', mb: 1 }}
    >
      {children}
    </Typography>
  );
}

/** A label/value line in the side panel. */
export function DetailRow({
  label,
  children,
  testId,
  sx,
}: {
  label: string;
  children: React.ReactNode;
  testId?: string;
  sx?: Record<string, unknown>;
}) {
  return (
    <Box sx={{ display: 'flex', gap: 1.5, py: 0.5, minWidth: 0, ...sx }}>
      <Typography level="body-sm" textColor="text.tertiary" sx={{ width: 84, flex: 'none' }}>
        {label}
      </Typography>
      <Typography level="body-sm" component="div" sx={{ minWidth: 0, overflowWrap: 'anywhere' }} data-testid={testId}>
        {children}
      </Typography>
    </Box>
  );
}
