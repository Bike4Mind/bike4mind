import { Stack, Typography } from '@mui/joy';
import type { AdminStatusTone } from '@client/app/utils/themes/admin';
import { StatusChip } from '../shared';

/** Scanner severities, most severe first. */
export const SEVERITY_LEVELS = ['critical', 'high', 'medium', 'low'] as const;
/** Active defense priorities, most severe first. */
export const PRIORITY_LEVELS = ['P0', 'P1', 'P2', 'P3'] as const;

type PillStyle = { tone: AdminStatusTone; dot?: boolean };

// One tone per level, so two neighbouring levels never share a color. The top level also carries a
// dot: bad and warn are the pair a red-green deficiency confuses most.
const PILL_STYLES: Readonly<Record<string, PillStyle>> = {
  critical: { tone: 'bad', dot: true },
  high: { tone: 'warn' },
  medium: { tone: 'info' },
  low: { tone: 'neutral' },
  P0: { tone: 'bad', dot: true },
  P1: { tone: 'warn' },
  P2: { tone: 'info' },
  P3: { tone: 'neutral' },
};
const UNKNOWN_LEVEL: PillStyle = { tone: 'neutral' };

const pillStyle = (severity: string): PillStyle =>
  Object.hasOwn(PILL_STYLES, severity) ? PILL_STYLES[severity] : UNKNOWN_LEVEL;

export const severityTone = (severity: string): AdminStatusTone => pillStyle(severity).tone;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export const countSeverities = <T extends string>(items: ReadonlyArray<{ severity: T }>) =>
  items.reduce<Partial<Record<T, number>>>((counts, item) => {
    counts[item.severity] = (counts[item.severity] ?? 0) + 1;
    return counts;
  }, {});

/** The pill for one severity or priority level: "High", or "16 high" with a count. */
export function SeverityPill({
  severity,
  count,
  'data-testid': testId,
}: {
  severity: string;
  count?: number;
  'data-testid'?: string;
}) {
  const { tone, dot } = pillStyle(severity);
  return (
    <StatusChip
      tone={tone}
      dot={dot}
      label={count === undefined ? capitalize(severity) : `${count.toLocaleString()} ${severity}`}
      data-testid={testId ?? `security-severity-pill-${severity}`}
    />
  );
}

/** One pill per level with a non-zero count, in the order given; quiet text when every count is zero. */
export function SeverityPills({
  counts,
  levels,
  emptyLabel = 'None',
  emptyLevel = 'body-md',
  testId,
}: {
  counts: Partial<Record<string, number>>;
  levels: readonly string[];
  emptyLabel?: string;
  /** The type level of the quiet text: table cell text by default, `body-sm` in a line of facts. */
  emptyLevel?: 'body-md' | 'body-sm';
  testId: string;
}) {
  const present = levels.filter(level => (counts[level] ?? 0) > 0);
  if (present.length === 0) {
    return (
      <Typography component="span" level={emptyLevel} sx={{ color: 'admin.inkMuted' }} data-testid={testId}>
        {emptyLabel}
      </Typography>
    );
  }
  return (
    <Stack direction="row" flexWrap="wrap" gap={0.5} data-testid={testId}>
      {present.map(level => (
        <SeverityPill key={level} severity={level} count={counts[level]} data-testid={`${testId}-${level}`} />
      ))}
    </Stack>
  );
}
