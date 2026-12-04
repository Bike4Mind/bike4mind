import type { ReactNode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IDataLakeSpendResponse } from '@bike4mind/common';
import { DataLakeSpendPanel } from './DataLakeSpendPanel';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const emptyLedger = {
  overTime: [],
  byModel: [],
  byFeature: [],
  totals: { requests: 0, cogsUsd: 0, creditsCharged: 0 },
};

const baseSummary = (overrides: Partial<IDataLakeSpendResponse> = {}): IDataLakeSpendResponse => ({
  dataLakeId: 'lake-1',
  days: 30,
  embeddingSpendMicroUsd: 0,
  spendEnabled: true,
  perRunBudgetMicroUsd: 5_000_000,
  perLakeBudgetMicroUsd: 100_000_000,
  perPeriodBudgetMicroUsd: 50_000_000,
  periodHours: 24,
  tierMultiplier: 1,
  ledger: emptyLedger,
  ...overrides,
});

const renderPanel = (props: Partial<React.ComponentProps<typeof DataLakeSpendPanel>> = {}) =>
  render(
    <Wrapper>
      <DataLakeSpendPanel
        summary={baseSummary()}
        days={30}
        onDaysChange={vi.fn()}
        isLoading={false}
        isFetching={false}
        error={null}
        onRefetch={vi.fn()}
        {...props}
      />
    </Wrapper>
  );

describe('DataLakeSpendPanel', () => {
  it('shows a loading indicator while loading', () => {
    renderPanel({ isLoading: true, summary: undefined });
    expect(screen.getByTestId('datalake-spend-loading')).toBeInTheDocument();
  });

  it('shows an error state without a full crash', () => {
    renderPanel({ error: new Error('boom'), summary: undefined });
    expect(screen.getByTestId('datalake-spend-error')).toBeInTheDocument();
  });

  it('shows the empty state for a brand-new lake (lifetime 0, no ledger rows)', () => {
    renderPanel({ summary: baseSummary({ embeddingSpendMicroUsd: 0 }) });
    expect(screen.getByTestId('datalake-spend-empty')).toHaveTextContent(/first file is indexed/i);
  });

  it('shows a distinct message for a lake that predates the ledger (lifetime > 0, no rows)', () => {
    renderPanel({ summary: baseSummary({ embeddingSpendMicroUsd: 5_000_000 }) });
    expect(screen.getByTestId('datalake-spend-empty')).toHaveTextContent(/since this feature shipped/i);
  });

  it('does not claim "no spend recorded" for a lake with research spend but no embeddings or ledger rows', () => {
    renderPanel({ summary: baseSummary({ embeddingSpendMicroUsd: 0, researchLifetimeUsd: 3 }) });
    expect(screen.getByTestId('datalake-spend-lifetime')).toHaveTextContent('$3.00');
    const empty = screen.getByTestId('datalake-spend-empty');
    expect(empty).toHaveTextContent(/since this feature shipped/i);
    expect(empty).not.toHaveTextContent(/no spend recorded yet/i);
  });

  it('renders breakdown tables once ledger rows exist', () => {
    renderPanel({
      summary: baseSummary({
        embeddingSpendMicroUsd: 5_000_000,
        researchLifetimeUsd: 0,
        ledger: {
          ...emptyLedger,
          byModel: [
            { provider: 'openai', model: 'text-embedding-3-small', requests: 2, cogsUsd: 5, creditsCharged: 0 },
          ],
          totals: { requests: 2, cogsUsd: 5, creditsCharged: 0 },
        },
      }),
    });
    expect(screen.queryByTestId('datalake-spend-empty')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-spend-model-table')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-spend-feature-table')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-spend-overtime-table')).toBeInTheDocument();
  });

  // Research judge cost reaches the ledger under feature 'operations', but a curator who
  // never touched an upload would not recognize that name - this is the one place it says "Research".
  it('labels research and ingestion spend distinctly in the by-feature breakdown', () => {
    renderPanel({
      summary: baseSummary({
        embeddingSpendMicroUsd: 5_000_000,
        researchLifetimeUsd: 1,
        ledger: {
          ...emptyLedger,
          byFeature: [
            { feature: 'embedding', requests: 3, cogsUsd: 4, creditsCharged: 0 },
            { feature: 'operations', requests: 12, cogsUsd: 1, creditsCharged: 0 },
          ],
          totals: { requests: 15, cogsUsd: 5, creditsCharged: 0 },
        },
      }),
    });
    expect(screen.getByText('File ingestion')).toBeInTheDocument();
    expect(screen.getByText('Research')).toBeInTheDocument();
  });

  // A feature this build does not know a friendly label for must still render something legible
  // rather than crash the table - same defensive-degrade rule LakeConfigHistorySection follows.
  it('falls back to the raw feature name for one this build has no label for', () => {
    renderPanel({
      summary: baseSummary({
        embeddingSpendMicroUsd: 1,
        ledger: {
          ...emptyLedger,
          byFeature: [{ feature: 'chat', requests: 1, cogsUsd: 1, creditsCharged: 0 }],
          totals: { requests: 1, cogsUsd: 1, creditsCharged: 0 },
        },
      }),
    });
    expect(screen.getByText('chat')).toBeInTheDocument();
  });

  // The by-day breakdown buckets in UTC, so an evening run showed up under the next day
  // with nothing telling the viewer why - the fix is labeling the bucket, not re-deriving it.
  it("labels the by-day breakdown as UTC rather than implying the viewer's own timezone", () => {
    renderPanel({
      summary: baseSummary({
        embeddingSpendMicroUsd: 1,
        ledger: { ...emptyLedger, totals: { requests: 1, cogsUsd: 1, creditsCharged: 0 } },
      }),
    });
    expect(screen.getByText('By day (UTC)')).toBeInTheDocument();
  });

  // The copy cited the per-upload-batch budget even when the spend on screen came from a
  // research run, which never touches an upload batch at all.
  it("names the per-run budget as an ingestion figure, distinct from a research run's own ceiling", async () => {
    renderPanel();
    await userEvent.click(screen.getByTestId('datalake-spend-budgets-toggle'));
    const copy = screen.getByTestId('datalake-spend-perrun-cap');
    expect(copy).toHaveTextContent(/ingestion per-run budget/i);
    expect(copy).toHaveTextContent(/research run has its own cost ceiling/i);
  });

  // The panel used to tell every viewer that none of this lake's cost was charged to anyone. Research
  // judge spend is now debited from the lake owner's credits, so a blanket denial became false and
  // had to name which of the two streams is charged.
  it('says research spend is credit-charged and ingestion spend is recorded only', () => {
    renderPanel();
    const note = screen.getByTestId('datalake-spend-credit-note');
    expect(note).toHaveTextContent(/research judge spend is charged/i);
    expect(note).toHaveTextContent(/ingestion spend is recorded but not charged/i);
  });

  it('shows the halted-indexing alert (not an "off = unconstrained" reading) when spendEnabled is false', () => {
    renderPanel({ summary: baseSummary({ spendEnabled: false }) });
    const alert = screen.getByTestId('datalake-spend-disabled-alert');
    expect(alert).toBeInTheDocument();
    expect(alert).toHaveTextContent(/indexing is paused/i);
    expect(alert).not.toHaveTextContent(/turned off/i);
    expect(screen.queryByTestId('datalake-spend-lake-progress')).not.toBeInTheDocument();
  });

  it('shows an uncapped label instead of a progress bar when the per-lake budget is 0', async () => {
    renderPanel({ summary: baseSummary({ perLakeBudgetMicroUsd: 0 }) });
    await userEvent.click(screen.getByTestId('datalake-spend-budgets-toggle'));
    expect(screen.getByTestId('datalake-spend-lake-uncapped')).toBeInTheDocument();
  });

  it('clamps the progress bar visually past 100% but shows the true percentage in the label', () => {
    renderPanel({
      summary: baseSummary({ embeddingSpendMicroUsd: 140_000_000, perLakeBudgetMicroUsd: 100_000_000 }),
    });
    const progress = screen.getByTestId('datalake-spend-lake-progress');
    expect(progress).toHaveTextContent('140%');
  });

  // The per-lake budget gate reads the embedding meter only, so a lake at $80 embeddings + $40
  // research against a $100 budget is at 80%, not 120% - the bar must match the gate, not the
  // combined spend total.
  it('measures the per-lake budget bar against embedding spend only, excluding research', () => {
    renderPanel({
      summary: baseSummary({
        embeddingSpendMicroUsd: 80_000_000,
        researchLifetimeUsd: 40,
        perLakeBudgetMicroUsd: 100_000_000,
      }),
    });
    const progress = screen.getByTestId('datalake-spend-lake-progress');
    expect(progress).toHaveTextContent('Per-lake ingestion budget: $80.00 of $100.00 (80%)');
    expect(progress).not.toHaveTextContent('120%');
  });

  it('shows research spend on its own line, labelled as not capped by the per-lake budget', () => {
    renderPanel({
      summary: baseSummary({
        embeddingSpendMicroUsd: 80_000_000,
        researchLifetimeUsd: 40,
        perLakeBudgetMicroUsd: 100_000_000,
      }),
    });
    const research = screen.getByTestId('datalake-spend-research-lifetime');
    expect(research).toHaveTextContent('$40.00');
    expect(research).toHaveTextContent(/not capped by the per-lake budget/i);
  });

  it('keeps the combined lifetime chip across ingestion and research spend', () => {
    renderPanel({
      summary: baseSummary({ embeddingSpendMicroUsd: 80_000_000, researchLifetimeUsd: 40 }),
    });
    expect(screen.getByTestId('datalake-spend-lifetime')).toHaveTextContent('$120.00');
  });

  it('hides the research line when there is no research spend', () => {
    renderPanel({ summary: baseSummary({ embeddingSpendMicroUsd: 80_000_000, researchLifetimeUsd: 0 }) });
    expect(screen.queryByTestId('datalake-spend-research-lifetime')).not.toBeInTheDocument();
  });

  it('formats a sub-cent lifetime total via the shared formatUsd floor, not as $0.00', () => {
    renderPanel({
      summary: baseSummary({
        embeddingSpendMicroUsd: 50,
        ledger: { ...emptyLedger, totals: { requests: 1, cogsUsd: 0.00005, creditsCharged: 0 } },
      }),
    });
    expect(screen.getByTestId('datalake-spend-lifetime')).toHaveTextContent('<$0.0001');
  });

  it('leads with a summary line of window, lifetime and research spend', () => {
    renderPanel({
      summary: baseSummary({
        embeddingSpendMicroUsd: 8_000_000,
        researchLifetimeUsd: 2,
        ledger: { ...emptyLedger, totals: { requests: 4, cogsUsd: 6, creditsCharged: 0 } },
      }),
    });
    expect(screen.getByTestId('datalake-spend-summary')).toHaveTextContent(
      "$6.00 in the last 30 days, $10.00 lifetime, $2.00 of it on research (charged to the lake owner's credits)."
    );
  });

  it('leaves research out of the summary line when there is none', () => {
    renderPanel({ summary: baseSummary({ embeddingSpendMicroUsd: 1_000_000 }) });
    const line = screen.getByTestId('datalake-spend-summary');
    expect(line).toHaveTextContent('$0.00 in the last 30 days, $1.00 lifetime.');
    expect(line).not.toHaveTextContent(/research/i);
  });

  it('keeps the budget lines collapsed by default and opens them on toggle', async () => {
    renderPanel({ summary: baseSummary({ embeddingSpendMicroUsd: 10_000_000 }) });
    const toggle = screen.getByTestId('datalake-spend-budgets-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('datalake-spend-lake-progress')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-spend-perrun-cap')).not.toBeInTheDocument();
    expect(screen.queryByText(/platform-wide budget/i)).not.toBeInTheDocument();

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('datalake-spend-lake-progress')).toHaveTextContent('(10%)');
    expect(screen.getByText(/platform-wide budget/i)).toBeInTheDocument();
  });

  it('opens the budgets and warns in the summary when a lake nears its per-lake budget', () => {
    renderPanel({ summary: baseSummary({ embeddingSpendMicroUsd: 85_000_000 }) });
    expect(screen.getByTestId('datalake-spend-budgets-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('datalake-spend-lake-progress')).toHaveTextContent('(85%)');
    expect(screen.getByTestId('datalake-spend-summary')).toHaveTextContent('Per-lake ingestion budget is 85% used.');
  });

  it('does not warn in the summary below the warning threshold', () => {
    renderPanel({ summary: baseSummary({ embeddingSpendMicroUsd: 50_000_000 }) });
    expect(screen.getByTestId('datalake-spend-summary')).not.toHaveTextContent(/budget/i);
  });
});
