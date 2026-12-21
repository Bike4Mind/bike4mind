import { describe, it, expect, vi } from 'vitest';
import { RESEARCH_RUN_STALE_AFTER_MS, type ResearchBudgetLedgerRow } from '@bike4mind/common';
import {
  assertPlatformResearchBudget,
  committedResearchSpendMicroUsd,
  isPlatformBudgetExhaustedError,
  utcMonthStart,
} from './researchBudget';

const NOW = new Date('2026-03-15T12:00:00.000Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const STALE_MIN = RESEARCH_RUN_STALE_AFTER_MS / 60_000 + 1;

const row = (overrides: Partial<ResearchBudgetLedgerRow>): ResearchBudgetLedgerRow => ({
  status: 'completed',
  createdAt: minutesAgo(120),
  startedAt: minutesAgo(119),
  spentMicroUsd: 0,
  costCeilingMicroUsd: 5_000_000,
  ...overrides,
});

describe('utcMonthStart', () => {
  it('is the first instant of the UTC month, whatever the local zone', () => {
    expect(utcMonthStart(new Date('2026-03-31T23:59:59.999Z'))).toEqual(new Date('2026-03-01T00:00:00.000Z'));
    expect(utcMonthStart(new Date('2026-04-01T00:00:00.000Z'))).toEqual(new Date('2026-04-01T00:00:00.000Z'));
    expect(utcMonthStart(new Date('2027-01-01T00:00:00.000Z'))).toEqual(new Date('2027-01-01T00:00:00.000Z'));
  });
});

describe('committedResearchSpendMicroUsd', () => {
  it('counts a finished run, failed included, at what it spent and ignores its ceiling', () => {
    const rows = [
      row({ status: 'completed', spentMicroUsd: 1_000_000 }),
      row({ status: 'failed', spentMicroUsd: 250_000 }),
    ];
    expect(committedResearchSpendMicroUsd(rows, NOW)).toBe(1_250_000);
  });

  it('counts a live running run at its ceiling, not at what it has spent so far', () => {
    const rows = [
      row({ status: 'running', startedAt: minutesAgo(2), spentMicroUsd: 10, costCeilingMicroUsd: 3_000_000 }),
    ];
    expect(committedResearchSpendMicroUsd(rows, NOW)).toBe(3_000_000);
  });

  it('counts a running run past the stale bound at its spent amount', () => {
    const rows = [
      row({
        status: 'running',
        startedAt: minutesAgo(STALE_MIN),
        spentMicroUsd: 400_000,
        costCeilingMicroUsd: 3_000_000,
      }),
    ];
    expect(committedResearchSpendMicroUsd(rows, NOW)).toBe(400_000);
  });

  it('keeps a run exactly at the stale bound in flight', () => {
    const startedAt = new Date(NOW.getTime() - RESEARCH_RUN_STALE_AFTER_MS);
    const rows = [row({ status: 'running', startedAt, spentMicroUsd: 1, costCeilingMicroUsd: 3_000_000 })];
    expect(committedResearchSpendMicroUsd(rows, NOW)).toBe(3_000_000);
  });

  it('counts a queued run at its ceiling until it goes stale', () => {
    const live = row({ status: 'queued', startedAt: null, createdAt: minutesAgo(1), costCeilingMicroUsd: 2_000_000 });
    const stale = row({
      status: 'queued',
      startedAt: null,
      createdAt: minutesAgo(STALE_MIN),
      costCeilingMicroUsd: 2_000_000,
    });
    expect(committedResearchSpendMicroUsd([live], NOW)).toBe(2_000_000);
    expect(committedResearchSpendMicroUsd([stale], NOW)).toBe(0);
  });

  it('sums mixed rows and accepts ISO strings from a lean read', () => {
    const rows = [
      row({ status: 'completed', spentMicroUsd: 1_000_000 }),
      row({ status: 'running', startedAt: minutesAgo(1).toISOString(), costCeilingMicroUsd: 2_000_000 }),
      row({ status: 'running', startedAt: minutesAgo(STALE_MIN).toISOString(), spentMicroUsd: 500_000 }),
    ];
    expect(committedResearchSpendMicroUsd(rows, NOW)).toBe(3_500_000);
  });
});

describe('assertPlatformResearchBudget', () => {
  const makeDb = (rows: ResearchBudgetLedgerRow[], defaultBudgetUsd?: string) => {
    const listBudgetLedgerRows = vi.fn(async () => rows);
    const findBySettingNames = vi.fn(async () =>
      defaultBudgetUsd === undefined
        ? []
        : [{ settingName: 'platformLakeResearchBudgetMonthlyUsdDefault', settingValue: defaultBudgetUsd }]
    );
    const findAll = vi.fn(async () => []);
    return {
      listBudgetLedgerRows,
      adapters: {
        db: { dataLakeResearchRuns: { listBudgetLedgerRows }, adminSettings: { findBySettingNames, findAll } },
        now: () => NOW,
      } as unknown as Parameters<typeof assertPlatformResearchBudget>[2],
    };
  };

  it('queries the ledger from the UTC month start and passes the excluded run through', async () => {
    const { adapters, listBudgetLedgerRows } = makeDb([]);
    await assertPlatformResearchBudget({ id: 'lake-1' }, 1_000_000, adapters, 'run-9');
    expect(listBudgetLedgerRows).toHaveBeenCalledWith('lake-1', new Date('2026-03-01T00:00:00.000Z'), 'run-9');
  });

  it('passes while spend plus the ceiling stays within the $50 default', async () => {
    const { adapters } = makeDb([row({ spentMicroUsd: 45_000_000 })]);
    await expect(assertPlatformResearchBudget({ id: 'lake-1' }, 5_000_000, adapters)).resolves.toBeUndefined();
  });

  it('refuses with a 422 platform_budget_exhausted one micro-dollar over the default', async () => {
    const { adapters } = makeDb([row({ spentMicroUsd: 45_000_001 })]);
    const refusal = await assertPlatformResearchBudget({ id: 'lake-1' }, 5_000_000, adapters).catch(e => e);
    expect(isPlatformBudgetExhaustedError(refusal)).toBe(true);
    expect(refusal.statusCode ?? refusal.status).toBe(422);
    expect(refusal.additionalInfo).toEqual({ errorCode: 'platform_budget_exhausted' });
  });

  it('takes the admin default setting when the lake has no budget of its own', async () => {
    const { adapters } = makeDb([row({ spentMicroUsd: 6_000_000 })], '10');
    await expect(assertPlatformResearchBudget({ id: 'lake-1' }, 5_000_000, adapters)).rejects.toSatisfy(
      isPlatformBudgetExhaustedError
    );
    await expect(assertPlatformResearchBudget({ id: 'lake-1' }, 4_000_000, adapters)).resolves.toBeUndefined();
  });

  it('prefers the lake budget over the admin default, including a budget of 0', async () => {
    const { adapters } = makeDb([], '100');
    await expect(
      assertPlatformResearchBudget({ id: 'lake-1', researchBudgetMonthlyUsd: 0 }, 1, adapters)
    ).rejects.toSatisfy(isPlatformBudgetExhaustedError);
    await expect(
      assertPlatformResearchBudget({ id: 'lake-1', researchBudgetMonthlyUsd: 2 }, 2_000_000, adapters)
    ).resolves.toBeUndefined();
  });

  it('counts an in-flight run at its ceiling', async () => {
    const { adapters } = makeDb([
      row({ status: 'running', startedAt: minutesAgo(1), costCeilingMicroUsd: 48_000_000 }),
    ]);
    await expect(assertPlatformResearchBudget({ id: 'lake-1' }, 5_000_000, adapters)).rejects.toSatisfy(
      isPlatformBudgetExhaustedError
    );
  });
});
