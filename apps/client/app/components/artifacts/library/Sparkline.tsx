import React from 'react';
import { Box } from '@mui/joy';

export type SparklineProps = {
  /** Oldest first, e.g. ArtifactLiveState.viewsLast7Days. */
  values: readonly number[];
  width?: number;
  height?: number;
  'data-testid'?: string;
};

const PAD = 2;

/** The polyline's points. All zeros (or no data) is a flat line on the baseline, never NaN. */
export function sparklinePoints(values: readonly number[], width: number, height: number): string {
  const series = values.length >= 2 ? values : [values[0] ?? 0, values[0] ?? 0];
  const max = Math.max(0, ...series);
  const baseline = height - PAD;
  const step = width / (series.length - 1);
  return series
    .map((value, index) => {
      const y = max > 0 ? baseline - (Math.max(0, value) / max) * (height - 2 * PAD) : baseline;
      return `${Number((index * step).toFixed(2))},${Number(y.toFixed(2))}`;
    })
    .join(' ');
}

/** A 7-day trend in the success colour. Decorative: the views number next to it carries the meaning. */
export function Sparkline({ values, width = 64, height = 18, 'data-testid': testId }: SparklineProps) {
  return (
    <Box
      component="svg"
      aria-hidden
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      data-testid={testId}
      sx={{ display: 'block', flex: 'none', color: 'success.500', overflow: 'visible' }}
    >
      <polyline
        points={sparklinePoints(values, width, height)}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Box>
  );
}

export default Sparkline;
