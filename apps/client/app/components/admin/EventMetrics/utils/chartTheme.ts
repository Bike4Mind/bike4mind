import type { ChartStyle } from '@client/app/components/Charts/chartStyle';
import { ACCENT, AXIS_TICK, BAD, BORDER, GOOD, INK, INK_MUTED } from '../../shared/chartParts';

// recharts paints SVG attributes and inline styles, so colors are the admin CSS variables (shared with
// shared/chartParts.tsx) rather than sx tokens. The presets below replace every recharts default that
// paints a hex color on these charts: grid, axes, tooltip, cursor, slice edges and line dots. (The
// legend's inactive color never shows: no series can be hidden.)
const SURFACE = 'var(--joy-palette-admin-surface)';
const HOVER = 'var(--joy-palette-admin-hover)';
/** The faintest categorical step, as a share of `accent`. */
const MIN_SERIES_OPACITY = 0.3;

export { ACCENT as CHART_ACCENT, BAD as CHART_BAD, GOOD as CHART_GOOD };

/** A category with no assigned color: `inkMuted` at 40%, the guide's comparison tone. */
export const CHART_MUTED = `color-mix(in srgb, ${INK_MUTED} 40%, transparent)`;

/**
 * Colors for `count` categories that are not statuses (DESIGN_GUIDE "Data visualization"): `accent`
 * first, then `accent` stepped down in opacity to 30% for the last. Past about six categories use the
 * `chartSeries` palette token (utils/themes/admin.ts) instead.
 */
export function adminChartSeries(count: number): string[] {
  return Array.from({ length: Math.max(0, count) }, (_, index) => {
    if (index === 0) return ACCENT;
    return `color-mix(in srgb, ${ACCENT} ${Math.round(seriesOpacity(index, count) * 100)}%, transparent)`;
  });
}

function seriesOpacity(index: number, count: number): number {
  return 1 - ((1 - MIN_SERIES_OPACITY) * index) / (count - 1);
}

/** Text over series `index` of `count` from `adminChartSeries`: the card color on the dense steps, `ink` on the faint ones. */
export function adminChartTextOn(index: number, count: number): string {
  return index === 0 || seriesOpacity(index, count) >= 0.55 ? SURFACE : INK;
}

export const chartGridProps = { stroke: BORDER, strokeDasharray: '3 3' };

/** Axis, grid and label styles for the shared recharts components in the admin. */
export const adminChartStyle: ChartStyle = {
  tick: AXIS_TICK,
  tickLine: false,
  axisLabel: { fill: INK_MUTED, fontSize: AXIS_TICK.fontSize },
  gridStroke: BORDER,
  gridDash: chartGridProps.strokeDasharray,
  surface: SURFACE,
  cursorStroke: INK_MUTED,
  // The admin skin keeps its own fixed type scale (admin/DESIGN_GUIDE.md).
  px: designPx => designPx,
};

export const chartAxisProps = { tick: AXIS_TICK, tickLine: false, axisLine: { stroke: BORDER } };
export const chartTooltipProps = {
  cursor: { fill: HOVER, stroke: HOVER },
  contentStyle: {
    backgroundColor: SURFACE,
    border: `1px solid ${BORDER}`,
    borderRadius: 8,
    color: INK,
    fontSize: 12,
  },
  labelStyle: { color: INK_MUTED },
  itemStyle: { color: INK },
};
export const chartLegendProps = { wrapperStyle: { fontSize: 12 }, labelStyle: { color: INK_MUTED } };
/** Slice edges in the card color, so slices part without a white outline in dark mode. */
export const chartPieProps = { stroke: SURFACE };
/** Line dots in the accent; the hovered dot's ring takes the card color instead of white. */
export const chartLineDotProps = { dot: { fill: ACCENT, stroke: ACCENT }, activeDot: { stroke: SURFACE } };
/** Pie slice labels in `inkMuted`, so a faint slice color never sets the text color. */
export const CHART_LABEL_FILL = INK_MUTED;
