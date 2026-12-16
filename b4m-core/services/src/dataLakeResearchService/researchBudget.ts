import {
  PLATFORM_LAKE_RESEARCH_BUDGET_MONTHLY_USD_DEFAULT,
  RESEARCH_RUN_STALE_AFTER_MS,
  type IAdminSettingsRepository,
  type IDataLakeDocument,
  type IDataLakeResearchRunRepository,
  type ResearchBudgetLedgerRow,
} from '@bike4mind/common';
import { UnprocessableEntityError, getSettingsMap, getSettingsValue } from '@bike4mind/utils';

export const PLATFORM_BUDGET_EXHAUSTED_ERROR_CODE = 'platform_budget_exhausted';

const MICRO_USD_PER_USD = 1_000_000;

/** A 422 tagged `platform_budget_exhausted`: a platform lake has no research budget left this UTC month. */
export function platformBudgetExhaustedError(message: string): UnprocessableEntityError {
  return new UnprocessableEntityError(message, { errorCode: PLATFORM_BUDGET_EXHAUSTED_ERROR_CODE });
}

export function isPlatformBudgetExhaustedError(error: unknown): boolean {
  return (
    (error as { additionalInfo?: { errorCode?: unknown } } | null)?.additionalInfo?.errorCode ===
    PLATFORM_BUDGET_EXHAUSTED_ERROR_CODE
  );
}

export function utcMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

const atMs = (value: Date | string | null | undefined): number => (value ? new Date(value).getTime() : NaN);

/**
 * What the month's runs have committed: finished runs (failed included) at their `spentMicroUsd`,
 * in-flight ones at their cost ceiling. A `running` or `queued` row past `RESEARCH_RUN_STALE_AFTER_MS`
 * is abandoned (nothing reaps it) and counts at what it spent. Rows are already limited to the month.
 */
export function committedResearchSpendMicroUsd(rows: readonly ResearchBudgetLedgerRow[], now: Date): number {
  const staleBefore = now.getTime() - RESEARCH_RUN_STALE_AFTER_MS;
  return rows.reduce((total, row) => {
    if (row.status === 'completed' || row.status === 'failed') return total + row.spentMicroUsd;
    const heldSince = atMs(row.status === 'running' ? row.startedAt : row.createdAt);
    const inFlight = !Number.isNaN(heldSince) && heldSince >= staleBefore;
    return total + (inFlight ? row.costCeilingMicroUsd : row.spentMicroUsd);
  }, 0);
}

export interface PlatformResearchBudgetAdapters {
  db: {
    dataLakeResearchRuns: Pick<IDataLakeResearchRunRepository, 'listBudgetLedgerRows'>;
    adminSettings: Pick<IAdminSettingsRepository, 'findAll' | 'findBySettingNames'>;
  };
  now?: () => Date;
}

/**
 * Refuse a platform lake's research run that would take this UTC month past the lake's budget
 * (its own `researchBudgetMonthlyUsd`, else the admin default). Reads only the run ledger and the
 * settings: no user, key or account state. `excludeRunId` is the worker's own claimed row, which the
 * pre-flight already counted as its ceiling.
 */
export async function assertPlatformResearchBudget(
  lake: Pick<IDataLakeDocument, 'id' | 'researchBudgetMonthlyUsd'>,
  costCeilingMicroUsd: number,
  { db, now = () => new Date() }: PlatformResearchBudgetAdapters,
  excludeRunId?: string
): Promise<void> {
  const at = now();
  const settings = await getSettingsMap(db, {
    names: ['platformLakeResearchBudgetMonthlyUsdDefault'],
    skipCache: true,
  });
  const budgetUsd =
    lake.researchBudgetMonthlyUsd ??
    getSettingsValue(
      'platformLakeResearchBudgetMonthlyUsdDefault',
      settings,
      PLATFORM_LAKE_RESEARCH_BUDGET_MONTHLY_USD_DEFAULT
    );
  const budgetMicroUsd = Math.round(budgetUsd * MICRO_USD_PER_USD);

  const rows = await db.dataLakeResearchRuns.listBudgetLedgerRows(lake.id, utcMonthStart(at), excludeRunId);
  const committed = committedResearchSpendMicroUsd(rows, at);
  if (committed + costCeilingMicroUsd > budgetMicroUsd) {
    throw platformBudgetExhaustedError(
      "This data lake's monthly research budget is used up. Research resumes next month, or an administrator can raise the budget."
    );
  }
}
