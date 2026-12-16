import Box from '@mui/joy/Box';

/** The polyline's points over a width x height box, with a 1px inset so the stroke is never clipped. */
export function sparklinePoints(values: readonly number[], width: number, height: number): string {
  if (values.length === 0) return `0,${height - 1} ${width},${height - 1}`;
  const max = Math.max(0, ...values.map(value => (Number.isFinite(value) ? value : 0)));
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  const usable = height - 2;
  return values
    .map((value, index) => {
      const safe = Number.isFinite(value) ? Math.max(0, value) : 0;
      // All zeros (max 0) is a flat line on the baseline, never a division by zero.
      const y = max === 0 ? height - 1 : height - 1 - (safe / max) * usable;
      const x = values.length > 1 ? index * step : width / 2;
      return `${round(x)},${round(y)}`;
    })
    .join(' ');
}

const round = (value: number) => Math.round(value * 100) / 100;

/** A 7-day view trend. Decorative: the views number beside it carries the meaning. */
export function Sparkline({
  values,
  width = 56,
  height = 16,
  fluid = false,
}: {
  values: readonly number[];
  width?: number;
  height?: number;
  /** Stretch to the space the parent gives it instead of `width`. */
  fluid?: boolean;
}) {
  return (
    <Box
      component="svg"
      width={fluid ? '100%' : width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio={fluid ? 'none' : undefined}
      aria-hidden="true"
      focusable="false"
      data-testid="artifacts-place-sparkline"
      sx={{ color: 'success.plainColor', flexShrink: 0, display: 'block' }}
    >
      <polyline
        points={sparklinePoints(values, width, height)}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </Box>
  );
}
