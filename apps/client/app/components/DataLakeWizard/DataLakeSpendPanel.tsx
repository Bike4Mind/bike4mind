import React, { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  LinearProgress,
  Stack,
  ToggleButtonGroup,
  Typography,
} from '@mui/joy';
import RefreshIcon from '@mui/icons-material/Refresh';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import type { IDataLakeSpendResponse, UsageEventFeature } from '@bike4mind/common';
import { formatUsd } from '@client/app/utils/formatUsd';
import { BreakdownTable } from '@client/app/components/common/BreakdownTable';

const DAY_RANGES = [30, 60, 90] as const;
type DayRange = (typeof DAY_RANGES)[number];

const microToUsd = (microUsd: number) => microUsd / 1_000_000;

/**
 * Research-run judge cost was invisible on this tab even after it started reaching the
 * ledger, because nothing distinguished it from ingestion spend in the totals above. Today,
 * `dataLakeId` is attached to a UsageEvent only by `fabFileVectorize.ts` (`'embedding'`) and
 * `runLakeResearch.ts` (`'operations'`, see `recordOperationalUsage`'s own doc comment) - so
 * within one lake's ledger, every `'operations'` row is currently a research judge call. Nothing
 * enforces that pairing, though: a raw feature name is shown for anything else (there is none
 * today), and a future THIRD lake-attributed producer of `'operations'` spend would silently
 * inherit the "Research" label below and must revisit this map.
 */
const FEATURE_LABEL: Partial<Record<UsageEventFeature, string>> = {
  embedding: 'File ingestion',
  operations: 'Research',
};
const featureLabel = (feature: UsageEventFeature): string => FEATURE_LABEL[feature] ?? feature;

const BUDGET_WARNING_PCT = 80;

const budgetProgressColor = (pct: number): 'primary' | 'warning' | 'danger' => {
  if (pct >= 100) return 'danger';
  if (pct >= BUDGET_WARNING_PCT) return 'warning';
  return 'primary';
};

export interface DataLakeSpendPanelProps {
  summary: IDataLakeSpendResponse | undefined;
  days: DayRange;
  onDaysChange: (days: DayRange) => void;
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  onRefetch: () => void;
}

/**
 * Owner-facing spend view for one data lake. Pure/presentational - all data comes via
 * props, no fetching here - so it needs no QueryClientProvider in tests.
 */
export function DataLakeSpendPanel({
  summary,
  days,
  onDaysChange,
  isLoading,
  isFetching,
  error,
  onRefetch,
}: DataLakeSpendPanelProps) {
  // null until the viewer toggles, so the default can follow data that arrives after mount.
  const [budgetsToggled, setBudgetsToggled] = useState<boolean | null>(null);

  if (isLoading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }} data-testid="datalake-spend-loading">
        <CircularProgress size="sm" />
      </Box>
    );
  }

  if (error) {
    return (
      <Alert color="danger" size="sm" data-testid="datalake-spend-error">
        Could not load spend for this data lake. Try again shortly.
      </Alert>
    );
  }

  if (!summary) return null;

  const ingestionLifetimeUsd =
    summary.embeddingSpendMicroUsd !== null ? microToUsd(summary.embeddingSpendMicroUsd) : null;
  const researchLifetimeUsd = summary.researchLifetimeUsd ?? 0;
  const lifetimeUsd = ingestionLifetimeUsd !== null ? ingestionLifetimeUsd + researchLifetimeUsd : null;
  const windowUsd = summary.ledger.totals.cogsUsd;
  const lakeBudgetUsd = microToUsd(summary.perLakeBudgetMicroUsd);
  const periodBudgetUsd = microToUsd(summary.perPeriodBudgetMicroUsd);
  const runBudgetUsd = microToUsd(summary.perRunBudgetMicroUsd);
  // The per-lake budget caps INGESTION only, so the bar reads the embedding meter only - the same
  // number `enforceEmbeddingSpendGate` compares against (must stay in sync). Research is not part of
  // this percentage; it gets its own line below, labelled as uncapped by this budget.
  const lakePct =
    summary.perLakeBudgetMicroUsd > 0 && ingestionLifetimeUsd !== null
      ? (ingestionLifetimeUsd / lakeBudgetUsd) * 100
      : null;
  const lakeNearCap = summary.spendEnabled && lakePct !== null && lakePct >= BUDGET_WARNING_PCT;
  const budgetsOpen = budgetsToggled ?? lakeNearCap;

  // A lake with no ledger rows yet is either brand-new (no lifetime spend of either kind) or predates
  // this feature's ship date (lifetime spend nonzero) - the two need distinct copy. Research counts
  // toward lifetime spend so the empty state never contradicts the Lifetime chip.
  const hasNoLedgerRows = summary.ledger.totals.requests === 0;
  const hasLifetimeSpend = (summary.embeddingSpendMicroUsd ?? 0) > 0 || researchLifetimeUsd > 0;
  const isBrandNew = hasNoLedgerRows && !hasLifetimeSpend;
  const predatesLedger = hasNoLedgerRows && hasLifetimeSpend;

  return (
    <Stack gap={2} data-testid="datalake-spend-panel">
      <Stack direction="row" alignItems="center" justifyContent="space-between">
        <ToggleButtonGroup
          size="sm"
          value={String(days)}
          onChange={(_e, value) => value && onDaysChange(Number(value) as DayRange)}
          data-testid="datalake-spend-range-toggle"
        >
          {DAY_RANGES.map(range => (
            <Button key={range} value={String(range)}>
              {range}d
            </Button>
          ))}
        </ToggleButtonGroup>
        <IconButton
          size="sm"
          variant="plain"
          onClick={onRefetch}
          loading={isFetching}
          aria-label="Refresh spend"
          data-testid="datalake-spend-refresh-btn"
        >
          <RefreshIcon fontSize="small" />
        </IconButton>
      </Stack>

      <Alert size="sm" variant="soft" color="neutral" data-testid="datalake-spend-credit-note">
        This is recorded cost attributed to this lake. Research judge spend is charged to the lake owner&apos;s credits;
        file-ingestion spend is recorded but not charged.
      </Alert>

      <Typography level="body-sm" data-testid="datalake-spend-summary">
        {formatUsd(windowUsd)} in the last {days} days,{' '}
        {lifetimeUsd !== null ? `${formatUsd(lifetimeUsd)} lifetime` : 'lifetime total unavailable'}
        {researchLifetimeUsd > 0 &&
          `, ${formatUsd(researchLifetimeUsd)} of it on research (charged to the lake owner's credits)`}
        .
        {lakeNearCap && (
          <Typography component="span" color={budgetProgressColor(lakePct ?? 0)}>
            {' '}
            Per-lake ingestion budget is {Math.round(lakePct ?? 0)}% used.
          </Typography>
        )}
      </Typography>

      <Stack direction="row" gap={1} flexWrap="wrap">
        <Chip data-testid="datalake-spend-lifetime" variant="soft">
          Lifetime: {lifetimeUsd !== null ? formatUsd(lifetimeUsd) : 'n/a'}
        </Chip>
        <Chip data-testid="datalake-spend-window-total" variant="soft">
          Last {days}d: {formatUsd(windowUsd)}
        </Chip>
      </Stack>

      {!summary.spendEnabled ? (
        <Alert size="sm" color="warning" data-testid="datalake-spend-disabled-alert">
          Indexing is paused: a platform admin turned embedding spend off. Totals above are historical.
        </Alert>
      ) : (
        <Box>
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            onClick={() => setBudgetsToggled(!budgetsOpen)}
            aria-expanded={budgetsOpen}
            aria-controls="datalake-spend-budgets"
            endDecorator={budgetsOpen ? <ExpandLessIcon /> : <ExpandMoreIcon />}
            data-testid="datalake-spend-budgets-toggle"
          >
            Budgets
          </Button>
          {budgetsOpen && (
            <Stack gap={1.5} id="datalake-spend-budgets" sx={{ mt: 1 }}>
              {summary.perLakeBudgetMicroUsd > 0 && lakePct !== null ? (
                <Box data-testid="datalake-spend-lake-progress">
                  <Typography level="body-sm">
                    Per-lake ingestion budget: {formatUsd(ingestionLifetimeUsd ?? 0)} of {formatUsd(lakeBudgetUsd)} (
                    {Math.round(lakePct)}%)
                  </Typography>
                  <LinearProgress
                    determinate
                    value={Math.min(lakePct, 100)}
                    color={budgetProgressColor(lakePct)}
                    sx={{ mt: 0.5 }}
                  />
                </Box>
              ) : (
                <Typography level="body-sm" data-testid="datalake-spend-lake-uncapped">
                  Per-lake ingestion budget: uncapped
                </Typography>
              )}
              {researchLifetimeUsd > 0 && (
                <Typography level="body-sm" data-testid="datalake-spend-research-lifetime">
                  Research: {formatUsd(researchLifetimeUsd)} lifetime (not capped by the per-lake budget; each research
                  run has its own cost ceiling)
                </Typography>
              )}
              <Typography level="body-sm" data-testid="datalake-spend-perrun-cap">
                Ingestion per-run budget: {formatUsd(runBudgetUsd)} (applies per upload batch; a research run has its
                own cost ceiling, set per saved configuration, and is charged against the lake owner&apos;s credits)
              </Typography>
              <Typography level="body-sm">
                Platform-wide budget: {formatUsd(periodBudgetUsd)} per {summary.periodHours}h (shared across every lake)
              </Typography>
            </Stack>
          )}
        </Box>
      )}

      {isBrandNew ? (
        <Typography level="body-sm" color="neutral" data-testid="datalake-spend-empty">
          No spend recorded yet. Costs appear here after the first file is indexed or research run completes.
        </Typography>
      ) : predatesLedger ? (
        <Typography level="body-sm" color="neutral" data-testid="datalake-spend-empty">
          Detailed breakdown is available for spend recorded since this feature shipped; the lifetime total above
          includes earlier spend.
        </Typography>
      ) : (
        <Stack gap={2}>
          <BreakdownTable
            title="By model"
            testid="datalake-spend-model-table"
            keyLabel="Model"
            rows={summary.ledger.byModel.map(r => ({
              key: `${r.provider}-${r.model}`,
              label: `${r.provider} / ${r.model}`,
              requests: r.requests,
              cogsUsd: r.cogsUsd,
              creditsCharged: r.creditsCharged,
            }))}
          />
          <BreakdownTable
            title="By feature"
            testid="datalake-spend-feature-table"
            keyLabel="Feature"
            rows={summary.ledger.byFeature.map(r => ({
              key: r.feature,
              label: featureLabel(r.feature),
              requests: r.requests,
              cogsUsd: r.cogsUsd,
              creditsCharged: r.creditsCharged,
            }))}
          />
          <BreakdownTable
            title="By day (UTC)"
            testid="datalake-spend-overtime-table"
            keyLabel="Day"
            rows={summary.ledger.overTime.map(r => ({
              key: r.day,
              label: r.day,
              requests: r.requests,
              cogsUsd: r.cogsUsd,
              creditsCharged: r.creditsCharged,
            }))}
          />
        </Stack>
      )}
    </Stack>
  );
}
