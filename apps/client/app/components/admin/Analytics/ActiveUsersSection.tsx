import { useMemo, useState } from 'react';
import { Box, Divider, Typography, useTheme } from '@mui/joy';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { UNCLASSIFIED_SOURCE } from '@bike4mind/common';
import type { ActiveUserCounts, ActiveUsersDay, AnalyticsOverview } from '@client/app/utils/analyticsOverview';
import { DataTable, SegmentedControl, type DataColumn } from '../shared';
import { AnalyticsSection } from './AnalyticsSection';
import { comparisonLine, formatCount, formatDayLabel } from './analyticsFormat';
import { buildActiveUsersLineRows, pendingDaysBeforePartial } from './activeUsersLineRows';
import { isIsolatedPoint } from './isolatedPoint';

type ActiveUsersMode = 'users' | 'surface';
const MODE_OPTIONS = [
  { value: 'users', label: 'Active users' },
  { value: 'surface', label: 'By surface' },
] as const;

// Fixed order so a surface keeps its color whatever the range.
const SOURCE_ORDER = ['web', 'cli', 'desktop', 'mcp', 'api', 'agent', UNCLASSIFIED_SOURCE];
const SOURCE_LABELS: Record<string, string> = {
  web: 'Web',
  cli: 'CLI',
  desktop: 'Desktop',
  mcp: 'MCP',
  api: 'API',
  agent: 'Agent',
  [UNCLASSIFIED_SOURCE]: 'Unclassified',
};
const PARTIAL_DASH = '4 4';

type TooltipEntry = { name?: string | number; value?: unknown; color?: string; payload?: { day?: string } };
const splitLine = (counts: ActiveUserCounts | null | undefined) =>
  counts
    ? `DAU ${formatCount(counts.dau)}, WAU ${formatCount(counts.wau)}, MAU ${formatCount(counts.mau)}`
    : 'not recorded';

/** The hovered day's series, then its external and internal active users whichever accounts are selected. */
export function ActiveUsersTooltip({
  active,
  payload,
  label,
  daysById,
}: {
  active?: boolean;
  payload?: readonly TooltipEntry[];
  label?: string | number;
  daysById: ReadonlyMap<string, ActiveUsersDay>;
}) {
  const day = payload?.[0]?.payload?.day;
  if (!active || !payload?.length || !day) return null;
  const split = daysById.get(day);
  return (
    <Box
      data-testid="analytics-active-users-tooltip"
      sx={{
        bgcolor: 'admin.surface',
        border: '1px solid',
        borderColor: 'admin.border',
        borderRadius: '8px',
        px: 1.25,
        py: 0.75,
        color: 'admin.ink',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>{`${label} (UTC)`}</Typography>
      {payload
        .filter(entry => entry.value != null)
        .map(entry => (
          <Typography key={String(entry.name)} level="body-xs" sx={{ color: 'admin.ink' }}>
            <Box component="span" sx={{ color: entry.color }}>
              {'\u25CF '}
            </Box>
            {`${entry.name}: ${formatCount(Number(entry.value))}`}
          </Typography>
        ))}
      <Divider sx={{ my: 0.5 }} />
      <Typography level="body-xs" sx={{ color: 'admin.ink' }} data-testid="analytics-tooltip-external">
        {`External: ${splitLine(split?.external)}`}
      </Typography>
      <Typography level="body-xs" sx={{ color: 'admin.ink' }} data-testid="analytics-tooltip-internal">
        {`Internal: ${splitLine(split?.internal)}`}
      </Typography>
    </Box>
  );
}

type Props = {
  data: AnalyticsOverview | undefined;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onShowDefaultRange?: () => void;
};

export function ActiveUsersSection({ data, loading, error, onRetry, onShowDefaultRange }: Props) {
  const theme = useTheme();
  const admin = theme.palette.admin;
  const [mode, setMode] = useState<ActiveUsersMode>('users');

  const days = useMemo(() => data?.activeUsers.days ?? [], [data]);
  const daysById = useMemo(() => new Map(days.map(day => [day.day, day])), [days]);
  const compare = !!data?.window.previous;
  const sources = useMemo(
    () =>
      [...(data?.activeUsers.sources ?? [])].sort(
        (a, b) =>
          (SOURCE_ORDER.indexOf(a) + 1 || SOURCE_ORDER.length + 1) -
            (SOURCE_ORDER.indexOf(b) + 1 || SOURCE_ORDER.length + 1) || a.localeCompare(b)
      ),
    [data]
  );

  const lineRows = useMemo(
    () => buildActiveUsersLineRows(days).map(row => ({ ...row, label: formatDayLabel(row.day) })),
    [days]
  );
  const pendingDays = useMemo(() => pendingDaysBeforePartial(days), [days]);
  const surfaceRows = useMemo(
    () =>
      (data?.activeUsers.bySource ?? []).map(day => ({
        label: formatDayLabel(day.day),
        day: day.day,
        partial: day.partial,
        ...Object.fromEntries(sources.map(source => [source, day.counts ? (day.counts[source] ?? 0) : null])),
      })),
    [data, sources]
  );

  const mau = data?.stats.mau;
  const caption =
    mau?.value != null
      ? `MAU ${formatCount(mau.value)} at range end${
          compare && data ? `, ${comparisonLine(mau.value, mau.previous, data.window.completeDays)}` : ''
        }. UTC days; today is partial and dashed.`
      : 'UTC days; today is partial and dashed.';
  // The 04:00 UTC time must stay in sync with the AnalyticsRollup schedule in infra/analyticsRollup.ts.
  const pendingNote =
    pendingDays.length > 0
      ? ` No data yet for ${pendingDays.map(day => formatDayLabel(day)).join(', ')}: past days are filled in by a nightly job (04:00 UTC), so the dashed line skips to today until it runs.`
      : '';
  const ariaLabel =
    mode === 'users'
      ? `Line chart of daily, weekly and monthly active users per UTC day. ${caption}${pendingNote}`
      : 'Stacked bar chart of AI requests per UTC day by surface.';
  const axisTick = { fontSize: 12, fill: admin.inkMuted };
  const sourceColor = (source: string) => {
    const slot = SOURCE_ORDER.indexOf(source);
    const palette = admin.chartSeries;
    return palette[(slot === -1 ? SOURCE_ORDER.length + sources.indexOf(source) : slot) % palette.length];
  };

  const partialColor = (key: 'dau' | 'wau' | 'mau') =>
    key === 'mau' ? admin.accent : key === 'wau' ? admin.inkSecondary : admin.inkMuted;
  // A partial series is drawn with connectNulls, so its point is only alone when it is the series' only point.
  const isLonePartialPoint = (index: number, key: string) =>
    lineRows[index]?.[key as keyof (typeof lineRows)[number]] != null &&
    lineRows.filter(row => row[key as keyof typeof row] != null).length === 1;
  const isolatedDot = (key: string, color: string, isAlone = isIsolatedPoint<(typeof lineRows)[number]>) => {
    const renderDot = ({ index, cx, cy }: { index: number; cx?: number; cy?: number }) =>
      isAlone(lineRows, index, key) && cx != null && cy != null ? (
        <circle
          key={`${key}-${index}`}
          cx={cx}
          cy={cy}
          r={3}
          fill={color}
          data-testid="analytics-active-users-isolated-dot"
        />
      ) : (
        <g key={`${key}-${index}`} />
      );
    return renderDot;
  };

  const empty =
    mode === 'users'
      ? !days.some(day => [day.dau, day.wau, day.mau, day.apiDau].some(count => (count ?? 0) > 0))
      : !(data?.activeUsers.bySource ?? []).some(day => Object.values(day.counts ?? {}).some(count => count > 0));

  const chart =
    mode === 'users' ? (
      <Box role="img" aria-label={ariaLabel} data-testid="analytics-active-users-chart">
        <ResponsiveContainer width="100%" height={260}>
          <LineChart data={lineRows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid vertical={false} stroke={admin.border} />
            <XAxis dataKey="label" tick={axisTick} minTickGap={24} tickLine={false} />
            <YAxis tick={axisTick} width={44} allowDecimals={false} axisLine={false} tickLine={false} />
            <Tooltip content={<ActiveUsersTooltip daysById={daysById} />} />
            <Legend wrapperStyle={{ fontSize: 12, color: admin.inkSecondary }} />
            {compare && (
              <Line
                dataKey="previousMau"
                name="MAU, previous period"
                stroke={admin.inkMuted}
                strokeOpacity={0.4}
                strokeDasharray={PARTIAL_DASH}
                strokeWidth={2}
                dot={isolatedDot('previousMau', admin.inkMuted)}
                isAnimationActive={false}
              />
            )}
            <Line
              dataKey="dau"
              name="DAU"
              stroke={admin.inkMuted}
              strokeWidth={1.5}
              dot={isolatedDot('dau', admin.inkMuted)}
              isAnimationActive={false}
            />
            <Line
              dataKey="wau"
              name="WAU"
              stroke={admin.inkSecondary}
              strokeWidth={1.5}
              dot={isolatedDot('wau', admin.inkSecondary)}
              isAnimationActive={false}
            />
            <Line
              dataKey="mau"
              name="MAU"
              stroke={admin.accent}
              strokeWidth={2}
              dot={isolatedDot('mau', admin.accent)}
              isAnimationActive={false}
            />
            <Line
              dataKey="apiDau"
              name="External API users (not counted)"
              stroke={admin.inkMuted}
              strokeOpacity={0.6}
              strokeDasharray="1 3"
              strokeWidth={1.5}
              dot={isolatedDot('apiDau', admin.inkMuted)}
              isAnimationActive={false}
            />
            {(['dau', 'wau', 'mau'] as const).map(key => (
              <Line
                key={key}
                dataKey={`${key}Partial`}
                name={`${key.toUpperCase()} (today, partial)`}
                legendType="none"
                stroke={partialColor(key)}
                strokeDasharray={PARTIAL_DASH}
                strokeWidth={key === 'mau' ? 2 : 1.5}
                dot={isolatedDot(`${key}Partial`, partialColor(key), (_rows, index, dataKey) =>
                  isLonePartialPoint(index, dataKey)
                )}
                connectNulls
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </Box>
    ) : (
      <Box role="img" aria-label={ariaLabel} data-testid="analytics-surface-chart">
        <ResponsiveContainer width="100%" height={260}>
          <BarChart data={surfaceRows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap={1}>
            <CartesianGrid vertical={false} stroke={admin.border} />
            <XAxis dataKey="label" tick={axisTick} minTickGap={24} tickLine={false} />
            <YAxis tick={axisTick} width={44} allowDecimals={false} axisLine={false} tickLine={false} />
            <Tooltip cursor={{ fill: admin.hover }} content={<ActiveUsersTooltip daysById={daysById} />} />
            <Legend wrapperStyle={{ fontSize: 12, color: admin.inkSecondary }} />
            {sources.map(source => (
              <Bar
                key={source}
                dataKey={source}
                name={SOURCE_LABELS[source] ?? source}
                stackId="sources"
                fill={sourceColor(source)}
                isAnimationActive={false}
              >
                {surfaceRows.map(row => (
                  <Cell
                    key={row.day}
                    fill={sourceColor(source)}
                    fillOpacity={row.partial ? 0.45 : 1}
                    stroke={row.partial ? sourceColor(source) : admin.surface}
                    strokeDasharray={row.partial ? '3 2' : undefined}
                  />
                ))}
              </Bar>
            ))}
          </BarChart>
        </ResponsiveContainer>
      </Box>
    );

  type DayRow = (typeof days)[number];
  type SurfaceRow = (typeof surfaceRows)[number];
  const dayLabel = (day: string, partial: boolean) => `${day}${partial ? ' (partial)' : ''}`;
  const usersColumns: DataColumn<DayRow>[] = [
    { id: 'day', label: 'Day (UTC)', render: row => dayLabel(row.day, row.partial) },
    { id: 'dau', label: 'DAU', numeric: true, render: row => formatCount(row.dau) },
    { id: 'wau', label: 'WAU', numeric: true, render: row => formatCount(row.wau) },
    { id: 'mau', label: 'MAU', numeric: true, render: row => formatCount(row.mau) },
    { id: 'apiDau', label: 'External API users (not counted)', numeric: true, render: row => formatCount(row.apiDau) },
    ...(compare
      ? [
          {
            id: 'previousMau',
            label: 'MAU, previous',
            numeric: true,
            render: (row: DayRow) => formatCount(row.previousMau),
          },
        ]
      : []),
  ];
  const surfaceColumns: DataColumn<SurfaceRow>[] = [
    { id: 'day', label: 'Day (UTC)', render: row => dayLabel(row.day, row.partial) },
    ...sources.map(source => ({
      id: source,
      label: `${SOURCE_LABELS[source] ?? source} (requests)`,
      numeric: true,
      render: (row: SurfaceRow) => formatCount((row as Record<string, unknown>)[source] as number | null),
    })),
  ];
  const table =
    mode === 'users' ? (
      <DataTable
        rows={days}
        columns={usersColumns}
        getRowId={row => row.day}
        label="Active users per UTC day"
        onRetry={onRetry}
        pagination={false}
        maxHeight="320px"
        testId="analytics-active-users-table"
      />
    ) : (
      <DataTable
        rows={surfaceRows}
        columns={surfaceColumns}
        getRowId={row => row.day}
        label="AI requests per UTC day by surface"
        onRetry={onRetry}
        pagination={false}
        maxHeight="320px"
        testId="analytics-surface-table"
      />
    );

  return (
    <AnalyticsSection
      title="Active users"
      caption={
        mode === 'users' ? `${caption}${pendingNote}` : 'AI requests per UTC day by surface; system traffic excluded.'
      }
      action={
        <SegmentedControl
          options={MODE_OPTIONS}
          value={mode}
          onChange={setMode}
          aria-label="Active users view"
          data-testid="analytics-active-users-mode"
        />
      }
      loading={loading}
      error={error}
      onRetry={onRetry}
      empty={empty}
      onShowDefaultRange={onShowDefaultRange}
      chart={chart}
      table={table}
      testId="analytics-active-users"
    />
  );
}
