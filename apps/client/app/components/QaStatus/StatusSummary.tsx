import { FC, ReactNode } from 'react';
import { Alert, Box, Card, Chip, Stack, Typography } from '@mui/joy';
import { useTheme } from '@mui/joy/styles';
import type { QaSummary } from '@client/app/hooks/data/qaStatus';
import { parseIsoDay, spanDays, type DayRange } from './dateRange';
import { seriesColor } from './qaSeriesColors';

/** Both cards are on target at or above this rate. */
export const QA_PASS_RATE_TARGET = 0.98;
const TARGET_LABEL = `${Math.round(QA_PASS_RATE_TARGET * 100)}%`;

/** 0.98765 -> "98.8%"; null -> "-". Only a perfect rate reads 100.0%, so 1999/2000 is "99.9%". */
export function formatPercent(rate: number | null): string {
  if (rate === null) return '-';
  const pct = (rate * 100).toFixed(1);
  return rate < 1 && pct === '100.0' ? '99.9%' : `${pct}%`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const count = (n: number) => n.toLocaleString('en-US');
const ratio = (n: number, d: number) => (d > 0 ? n / d : null);

/** Product slugs are lowercase; the card title only raises the first letter. */
export const productTitle = (product: string) => product.charAt(0).toUpperCase() + product.slice(1);

/** Short names the team uses; any other product falls back to productTitle. */
const PRODUCT_LABELS: Record<string, string> = {
  bike4mind: 'B4M',
  feq: 'FEQ',
};
export const productLabel = (product: string) => PRODUCT_LABELS[product] ?? productTitle(product);

const shortDay = (day: string) =>
  (parseIsoDay(day) as Date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** "7 days (Nov 10 - Nov 16)"; one day names it once. */
function rangeLine(range: DayRange): string {
  const days = range.from === range.to ? shortDay(range.from) : `${shortDay(range.from)} - ${shortDay(range.to)}`;
  return `${plural(spanDays(range), 'day')} (${days})`;
}

/** "a", "a and b", "a, b and c". */
function joinAnd(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

interface SuiteRow {
  product: string;
  color: string;
  rate: number | null;
  detail: ReactNode;
}

/** A product's rate as a bar, with a tick at the target. Text beside it carries the figures. */
const SuiteBar: FC<{ row: SuiteRow }> = ({ row }) => (
  <Box
    data-testid="qa-summary-suite"
    sx={{ display: 'grid', gridTemplateColumns: '88px minmax(0, 1fr) 52px', columnGap: 1.5, alignItems: 'center' }}
  >
    <Stack direction="row" alignItems="center" spacing={1} sx={{ minWidth: 0 }}>
      <Box
        aria-hidden
        data-testid="qa-summary-swatch"
        sx={{ width: 10, height: 10, borderRadius: '2px', flexShrink: 0, bgcolor: row.color }}
      />
      <Typography level="body-sm" noWrap>
        {productLabel(row.product)}
      </Typography>
    </Stack>
    <Box aria-hidden sx={{ position: 'relative', height: 10, borderRadius: 'sm', bgcolor: 'background.level2' }}>
      <Box sx={{ height: '100%', borderRadius: 'sm', width: `${(row.rate ?? 0) * 100}%`, bgcolor: row.color }} />
      <Box
        sx={{
          position: 'absolute',
          top: -3,
          bottom: -3,
          left: `${QA_PASS_RATE_TARGET * 100}%`,
          width: '2px',
          bgcolor: 'text.primary',
        }}
      />
    </Box>
    <Typography level="body-sm" fontWeight="lg" textAlign="right">
      {formatPercent(row.rate)}
    </Typography>
    <Typography
      level="body-xs"
      textColor="text.tertiary"
      sx={{ gridColumn: '2 / 4', mt: 0.25, '& b': { color: 'text.primary' } }}
    >
      {row.detail}
    </Typography>
  </Box>
);

const RateCard: FC<{
  testId: string;
  title: string;
  rate: number | null;
  /** "of tests run passed, across every E2E suite (5,541 of 5,624)". */
  lead: ReactNode;
  explanation: ReactNode;
  rows: SuiteRow[];
  empty: string;
}> = ({ testId, title, rate, lead, explanation, rows, empty }) => {
  const onTarget = rate !== null && rate >= QA_PASS_RATE_TARGET;
  return (
    <Card variant="outlined" data-testid={testId} sx={{ gap: 2 }}>
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'minmax(0, 5fr) minmax(0, 6fr)' },
          gap: { xs: 2.5, sm: 3 },
        }}
      >
        <Stack spacing={1.25}>
          <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
            <Typography level="title-sm" textTransform="uppercase" letterSpacing="0.06em" textColor="text.secondary">
              {title}
            </Typography>
            {rate !== null && (
              <Chip
                data-testid="qa-summary-target"
                size="sm"
                variant="outlined"
                color={onTarget ? 'success' : 'danger'}
                // The title wraps instead; a shrunk chip would clip to "Below tar...".
                sx={{ flexShrink: 0 }}
              >
                {onTarget ? 'On target' : 'Below target'}
              </Chip>
            )}
          </Stack>
          {/* A figure, not a heading. */}
          <Typography level="h2" component="p" fontWeight="md" sx={{ fontSize: { xs: 'xl3', sm: 'xl4' } }}>
            {formatPercent(rate)}
          </Typography>
          {rows.length === 0 ? (
            <Typography level="body-sm">{empty}</Typography>
          ) : (
            <>
              <Typography level="body-sm" textColor="text.secondary" sx={{ '& b': { color: 'text.primary' } }}>
                {lead}
              </Typography>
              <Typography level="body-sm" textColor="text.tertiary">
                {explanation}
              </Typography>
            </>
          )}
        </Stack>
        {rows.length > 0 && (
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography level="body-xs" textColor="text.tertiary">
                By suite
              </Typography>
              <Box aria-hidden sx={{ width: '2px', height: 12, bgcolor: 'text.primary' }} />
              <Typography level="body-xs" textColor="text.tertiary">
                Target {TARGET_LABEL}
              </Typography>
            </Stack>
            {rows.map(row => (
              <SuiteBar key={row.product} row={row} />
            ))}
          </Stack>
        )}
      </Box>
    </Card>
  );
};

/**
 * Ops summary of scheduled runs over the selected range: one card for E2E and one for latency, each
 * with the rate across every product and a bar per product. Definitions live in server/qa/summary.ts.
 * `colorOrder` (every known product) keeps a product's color and place the same whichever products
 * are in range.
 */
const StatusSummary: FC<{
  summary: QaSummary;
  range: DayRange;
  branch: string;
  env?: string;
  colorOrder?: string[];
}> = ({ summary, range, branch, env, colorOrder = [] }) => {
  const theme = useTheme();
  const mode = theme.palette.mode === 'dark' ? 'dark' : 'light';
  // Summary identities can exceed the facet list. Their color must not depend on visible order.
  const fallbackIndex = (product: string) =>
    Array.from(product).reduce((sum, character) => sum + character.charCodeAt(0), 0);
  const indexOf = (product: string, i: number) => {
    const known = colorOrder.indexOf(product);
    if (known >= 0) return known;
    return colorOrder.length === 0 ? i : fallbackIndex(product);
  };
  const products = summary.products
    .map((p, i) => ({ ...p, index: indexOf(p.product, i) }))
    .sort((a, b) => {
      const ka = colorOrder.includes(a.product) ? a.index : Number.MAX_SAFE_INTEGER;
      const kb = colorOrder.includes(b.product) ? b.index : Number.MAX_SAFE_INTEGER;
      return ka - kb || a.product.localeCompare(b.product);
    });
  const colorFor = (index: number) => seriesColor(index, mode);

  const e2e = products.flatMap(p => (p.e2e ? [{ ...p.e2e, product: p.product, index: p.index }] : []));
  const e2ePassed = e2e.reduce((sum, s) => sum + s.passed, 0);
  const e2eTests = e2e.reduce((sum, s) => sum + s.tests, 0);

  const latency = products.flatMap(p => (p.latency ? [{ ...p.latency, product: p.product, index: p.index }] : []));
  const checksWithin = latency.reduce((sum, s) => sum + s.checksWithinLimit, 0);
  const checks = latency.reduce((sum, s) => sum + s.checks, 0);
  const runsPassed = joinAnd(
    latency.map(s => `${s.passedRuns} of ${s.runs} ${productLabel(s.product)} ${s.runs === 1 ? 'run' : 'runs'}`)
  );

  return (
    <Stack spacing={1.5} data-testid="qa-summary">
      <Box>
        <Typography level="title-md">Scheduled runs summary</Typography>
        <Typography level="body-sm">
          {rangeLine(range)} . branch {branch} . {env ?? 'all envs'} . all products
        </Typography>
      </Box>
      {summary.truncated && (
        <Alert color="warning" size="sm">
          Too many runs in this range; the oldest were left out.
        </Alert>
      )}
      {summary.products.length === 0 ? (
        <Typography data-testid="qa-summary-empty" level="body-sm">
          No scheduled runs in this range.
        </Typography>
      ) : (
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'repeat(2, minmax(0, 1fr))' },
            gap: 1.5,
          }}
        >
          <RateCard
            testId="qa-summary-e2e"
            title="E2E passing rate"
            rate={ratio(e2ePassed, e2eTests)}
            lead={
              <>
                of tests run passed, across every E2E suite (<b>{count(e2ePassed)}</b> of <b>{count(e2eTests)}</b>)
              </>
            }
            explanation={`Target ${TARGET_LABEL}. Passed out of tests run: planned skips are left out, tests that did not run or were aborted count against it.`}
            rows={e2e.map(s => ({
              product: s.product,
              color: colorFor(s.index),
              rate: s.passRate,
              detail: (
                <>
                  <b>{count(s.passed)}</b> of <b>{count(s.tests)}</b> tests run passed
                </>
              ),
            }))}
            empty="No scheduled E2E runs in this range."
          />
          <RateCard
            testId="qa-summary-latency"
            title="Latency passing rate"
            rate={ratio(checksWithin, checks)}
            lead={
              <>
                of latency checks finished within their time limit, across every latency suite (
                <b>{count(checksWithin)}</b> of <b>{count(checks)}</b>)
              </>
            }
            explanation={`Target ${TARGET_LABEL}. A check over its limit or with no data counts against it. A run can still fail with every check in time (a quality check failed), so ${runsPassed} passed.`}
            rows={latency.map(s => ({
              product: s.product,
              color: colorFor(s.index),
              rate: s.checkRate,
              detail: (
                <>
                  <b>{count(s.checksWithinLimit)}</b> of <b>{count(s.checks)}</b> checks in time
                </>
              ),
            }))}
            empty="No scheduled latency runs in this range."
          />
        </Box>
      )}
    </Stack>
  );
};

export default StatusSummary;
