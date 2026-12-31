import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IDataLakeResearchConfigDocument } from '@bike4mind/common';

// The credit pre-flight's gate. Off by default here so the scheduler's own rails are what every test
// below exercises; the credit-skip test at the bottom turns it on explicitly.
const { areCreditsEnforcedMock } = vi.hoisted(() => ({ areCreditsEnforcedMock: vi.fn() }));
vi.mock('../billing/isOperationalBillingEnabled', () => ({
  areCreditsEnforced: (...args: unknown[]) => areCreditsEnforcedMock(...args),
}));

import {
  addCadence,
  firstResearchRunAt,
  nextResearchRunAfter,
  RESEARCH_SCHEDULE_BATCH_MAX,
  RESEARCH_SCHEDULE_LEASE_MS,
  RESEARCH_SCHEDULE_RETRY_MS,
  RESEARCH_SCHEDULE_TICK_MS,
  runDueResearchSchedules,
  type ResearchScheduleAdapters,
} from './researchSchedule';

const NOW = new Date('2026-03-10T09:05:00.000Z');
const DUE_AT = new Date('2026-03-10T09:00:00.000Z');

const scheduledConfig = (overrides: Partial<IDataLakeResearchConfigDocument> = {}) =>
  ({
    id: 'config-1',
    dataLakeId: 'lake-1',
    name: 'Daily sweep',
    trigger: 'periodic',
    cadence: 'daily',
    reviewBacklogLimit: 10,
    nextRunAt: DUE_AT,
    createdByUserId: 'user-1',
    query: 'coastal erosion',
    maxResults: 10,
    maxProposals: 5,
    trustedDomains: [],
    reviewDomains: [],
    unlistedSources: 'review',
    allowedDomains: [],
    blockedDomains: [],
    minRelevance: 0.6,
    costCeilingMicroUsd: 50_000,
    proposedTags: [],
    ...overrides,
  }) as IDataLakeResearchConfigDocument;

const lakeFor = (dataLakeId: string, status: string = 'active') => ({ id: dataLakeId, status });

const makeAdapters = (
  overrides: {
    due?: IDataLakeResearchConfigDocument[];
    lakes?: Record<string, ReturnType<typeof lakeFor>>;
    pending?: Record<string, number>;
    active?: number;
    ownerCredits?: number;
    freeze?: { scopeType: 'User' | 'Organization' | 'apiKey'; frozenAt: Date } | null;
    enqueue?: ResearchScheduleAdapters['enqueue'];
    recordScheduleOutcome?: ReturnType<typeof vi.fn>;
  } = {}
) => {
  const due = overrides.due ?? [scheduledConfig()];
  const lakes = overrides.lakes ?? Object.fromEntries(due.map(c => [c.dataLakeId, lakeFor(c.dataLakeId)]));
  const dataLakes = { findById: vi.fn(async (id: string) => lakes[id] ?? null) };
  const configs = {
    claimDueConfigs: vi.fn(async () => due),
    recordScheduleOutcome: overrides.recordScheduleOutcome ?? vi.fn(async () => {}),
    findByIdInLake: vi.fn(async (id: string) => due.find(c => c.id === id) ?? null),
    recordRunStarted: vi.fn(async () => {}),
  };
  const runs = {
    createRun: vi.fn(async (input: { configId: string }) => ({ id: `run-of-${input.configId}`, ...input })),
    countActiveByLake: vi.fn(async () => overrides.active ?? 0),
    countStartedSince: vi.fn(async () => 0),
    findActiveRunTrigger: vi.fn(async () => 'periodic' as const),
  };
  const proposals = { countPendingByLakes: vi.fn(async () => overrides.pending ?? {}) };
  const record = vi.fn(async () => undefined);
  const enqueue = vi.fn(overrides.enqueue ?? (async () => {}));
  const logger = { info: vi.fn(), error: vi.fn() };
  const adapters = {
    db: {
      dataLakes,
      dataLakeResearchConfigs: configs,
      dataLakeResearchRuns: runs,
      dataLakeProposals: proposals,
      lakeConfigChangeEvents: { record },
      adminSettings: {},
      users: { findById: vi.fn(async () => ({ id: 'user-1', currentCredits: overrides.ownerCredits ?? 1_000_000 })) },
      organizations: { findById: vi.fn(async () => null), findMembershipOrgIds: vi.fn(async () => []) },
      spendFreezes: { findActiveForSubject: vi.fn(async () => overrides.freeze ?? null) },
    },
    enqueue,
    logger,
    now: () => NOW,
  } as unknown as ResearchScheduleAdapters;
  return { adapters, dataLakes, configs, runs, proposals, enqueue, logger, record };
};

describe('addCadence', () => {
  it('steps a month on the calendar, clamping to the last day of a shorter month', () => {
    expect(addCadence('monthly', new Date('2026-01-31T08:00:00.000Z'))).toEqual(new Date('2026-02-28T08:00:00.000Z'));
    expect(addCadence('monthly', new Date('2026-12-15T08:00:00.000Z'))).toEqual(new Date('2027-01-15T08:00:00.000Z'));
  });
});

describe('sub-daily cadences', () => {
  const HOUR = 60 * 60 * 1000;
  const cases = [
    ['hourly', 1],
    ['every_4_hours', 4],
    ['every_6_hours', 6],
    ['every_8_hours', 8],
  ] as const;

  it.each(cases)('%s steps by its period from the first slot and from the anchor', (cadence, hours) => {
    expect(addCadence(cadence, DUE_AT)).toEqual(new Date(DUE_AT.getTime() + hours * HOUR));
    expect(firstResearchRunAt(cadence, NOW)).toEqual(new Date(NOW.getTime() + hours * HOUR));
    const justAfter = new Date(DUE_AT.getTime() + hours * HOUR + 60_000);
    expect(nextResearchRunAfter(cadence, DUE_AT, justAfter)).toEqual(new Date(DUE_AT.getTime() + 2 * hours * HOUR));
  });

  it('claims an hourly config and schedules its next slot an hour after the anchor', async () => {
    const { adapters, configs } = makeAdapters({ due: [scheduledConfig({ cadence: 'hourly' })] });

    await runDueResearchSchedules(adapters);

    const [, claimed, outcome, nextRunAt] = configs.recordScheduleOutcome.mock.calls[0];
    expect(claimed).toBe('hourly');
    expect(outcome).toMatchObject({ outcome: 'started' });
    expect(nextRunAt).toEqual(new Date(DUE_AT.getTime() + HOUR));
  });
});

describe('nextResearchRunAfter', () => {
  it('anchors on the slot that came due, not on when the tick ran', () => {
    expect(nextResearchRunAfter('daily', DUE_AT, NOW)).toEqual(new Date('2026-03-11T09:00:00.000Z'));
  });

  // A scheduler that was down for a week must not come back to seven catch-up runs.
  it('steps past now after an outage instead of returning a slot already in the past', () => {
    const weekLate = new Date('2026-03-17T10:00:00.000Z');
    expect(nextResearchRunAfter('daily', DUE_AT, weekLate)).toEqual(new Date('2026-03-18T09:00:00.000Z'));
  });

  it('returns to the anchor day of the month after clamping to a shorter month', () => {
    const jan31 = new Date('2026-01-31T08:00:00.000Z');
    expect(nextResearchRunAfter('monthly', jan31, new Date('2026-02-01T00:00:00.000Z'))).toEqual(
      new Date('2026-02-28T08:00:00.000Z')
    );
    expect(nextResearchRunAfter('monthly', jan31, new Date('2026-02-28T09:00:00.000Z'))).toEqual(
      new Date('2026-03-31T08:00:00.000Z')
    );
  });
});

describe('runDueResearchSchedules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    areCreditsEnforcedMock.mockResolvedValue(false);
  });

  it('claims due configs under a lease and starts a periodic run for each', async () => {
    const { adapters, configs, runs, enqueue } = makeAdapters();

    const summary = await runDueResearchSchedules(adapters);

    expect(configs.claimDueConfigs).toHaveBeenCalledWith(
      NOW,
      new Date(NOW.getTime() + RESEARCH_SCHEDULE_LEASE_MS),
      RESEARCH_SCHEDULE_BATCH_MAX
    );
    expect(runs.createRun).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: 'periodic', startedByUserId: null })
    );
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'run-of-config-1' }),
      expect.objectContaining({ id: 'lake-1' })
    );
    expect(configs.recordScheduleOutcome).toHaveBeenCalledWith(
      'config-1',
      'daily',
      { outcome: 'started', at: NOW, runId: 'run-of-config-1' },
      new Date('2026-03-11T09:00:00.000Z')
    );
    expect(summary).toEqual({ claimed: 1, started: 1, skipped: 0, failed: 0 });
  });

  it('skips a lake whose pending proposals are at the limit, without writing a run or spending', async () => {
    const { adapters, configs, runs, enqueue } = makeAdapters({ pending: { 'lake-1': 10 } });

    const summary = await runDueResearchSchedules(adapters);

    expect(runs.createRun).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(configs.recordScheduleOutcome).toHaveBeenCalledWith(
      'config-1',
      'daily',
      { outcome: 'skipped', at: NOW, reason: 'review_backlog', pendingProposals: 10, reviewBacklogLimit: 10 },
      // The next regular slot: the run resumes on its own once someone has reviewed the queue.
      new Date('2026-03-11T09:00:00.000Z')
    );
    expect(summary.skipped).toBe(1);
  });

  it('records a paused periodic start as skipped and writes the next regular slot, not the lease or a retry', async () => {
    const { adapters, configs, runs, enqueue } = makeAdapters({ due: [scheduledConfig({ schedulePaused: true })] });

    const summary = await runDueResearchSchedules(adapters);

    expect(runs.createRun).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(configs.recordScheduleOutcome).toHaveBeenCalledWith(
      'config-1',
      'daily',
      { outcome: 'skipped', at: NOW, reason: 'schedule_paused' },
      new Date('2026-03-11T09:00:00.000Z')
    );
    expect(summary).toEqual({ claimed: 1, started: 0, skipped: 1, failed: 0 });
  });

  it('lets the next due run go ahead once the queue drops below the limit', async () => {
    const { adapters, runs } = makeAdapters({ pending: { 'lake-1': 9 } });

    const summary = await runDueResearchSchedules(adapters);

    expect(runs.createRun).toHaveBeenCalledTimes(1);
    expect(summary.started).toBe(1);
  });

  it('retries after one tick when another run is still in flight', async () => {
    const { adapters, configs, runs } = makeAdapters({ active: 1 });

    await runDueResearchSchedules(adapters);

    expect(runs.createRun).not.toHaveBeenCalled();
    expect(configs.recordScheduleOutcome).toHaveBeenCalledWith(
      'config-1',
      'daily',
      { outcome: 'skipped', at: NOW, reason: 'run_in_progress' },
      new Date(NOW.getTime() + RESEARCH_SCHEDULE_TICK_MS)
    );
    expect(RESEARCH_SCHEDULE_TICK_MS).toBe(15 * 60 * 1000);
  });

  // Two hourly configs on one lake: the first starts, the second is refused. Claims go oldest
  // nextRunAt first, so a retry as long as the period would leave the second behind the first forever.
  it('gives a second hourly config on the same lake a run across ticks', async () => {
    const lakeId = 'lake-1';
    const rows = new Map(
      ['config-a', 'config-b'].map((id, i) => [
        id,
        scheduledConfig({
          id,
          dataLakeId: lakeId,
          cadence: 'hourly',
          nextRunAt: new Date(DUE_AT.getTime() + i),
          scheduleAnchorAt: new Date(DUE_AT.getTime() + i),
        }),
      ])
    );
    let clock = NOW;
    let activeRuns = 0;
    const startedBy: string[] = [];
    const { adapters, configs, runs } = makeAdapters({ due: [...rows.values()] });
    configs.claimDueConfigs.mockImplementation(async (at: Date, leaseUntil: Date, limit: number) => {
      const due = [...rows.values()]
        .filter(c => c.nextRunAt && c.nextRunAt.getTime() <= at.getTime())
        .sort((x, y) => x.nextRunAt!.getTime() - y.nextRunAt!.getTime())
        .slice(0, limit);
      const snapshot = due.map(c => ({ ...c }) as IDataLakeResearchConfigDocument);
      due.forEach(c => (c.nextRunAt = leaseUntil));
      return snapshot;
    });
    configs.recordScheduleOutcome.mockImplementation(async (id: string, _c: string, _o: unknown, next: Date) => {
      rows.get(id)!.nextRunAt = next;
    });
    configs.findByIdInLake.mockImplementation(async (id: string) => rows.get(id) ?? null);
    runs.countActiveByLake.mockImplementation(async () => activeRuns);
    runs.createRun.mockImplementation(async (input: { configId: string }) => {
      activeRuns += 1;
      startedBy.push(input.configId);
      return { id: `run-of-${input.configId}-${startedBy.length}`, ...input };
    });
    (adapters as { now: () => Date }).now = () => clock;

    for (let tick = 0; tick < 12; tick += 1) {
      clock = new Date(NOW.getTime() + tick * RESEARCH_SCHEDULE_TICK_MS);
      await runDueResearchSchedules(adapters);
      activeRuns = 0; // the run settles before the next tick
    }

    expect(new Set(startedBy)).toEqual(new Set(['config-a', 'config-b']));
  });

  // A retried tick fires off-slot; the run that finally starts must not make that the new cadence.
  it('steps from the anchor, not from a retry time, once a retried run starts', async () => {
    const retriedAt = new Date(DUE_AT.getTime() + RESEARCH_SCHEDULE_RETRY_MS);
    const due = [scheduledConfig({ scheduleAnchorAt: new Date('2026-03-09T08:00:00.000Z'), nextRunAt: retriedAt })];
    const { adapters, configs } = makeAdapters({ due });

    await runDueResearchSchedules(adapters);

    const [, , outcome, nextRunAt] = configs.recordScheduleOutcome.mock.calls[0];
    expect(outcome).toMatchObject({ outcome: 'started' });
    expect(nextRunAt).toEqual(new Date('2026-03-11T08:00:00.000Z'));
  });

  it('records a failed start visibly and retries, without leaking the raw error to the card', async () => {
    const { adapters, configs, logger } = makeAdapters({
      enqueue: async () => {
        throw new Error('sqs: connect ECONNREFUSED 10.0.0.1');
      },
    });

    const summary = await runDueResearchSchedules(adapters);

    const [, , outcome, nextRunAt] = configs.recordScheduleOutcome.mock.calls[0];
    expect(outcome).toMatchObject({ outcome: 'failed', at: NOW });
    expect(outcome.error).not.toMatch(/ECONNREFUSED/);
    expect(nextRunAt).toEqual(new Date(NOW.getTime() + RESEARCH_SCHEDULE_RETRY_MS));
    expect(logger.error).toHaveBeenCalled();
    expect(summary.failed).toBe(1);
  });

  it('keeps going past one lake that faults', async () => {
    const due = [scheduledConfig({ id: 'broken', dataLakeId: 'lake-x' }), scheduledConfig({ id: 'healthy' })];
    const { adapters, proposals, runs } = makeAdapters({ due });
    proposals.countPendingByLakes.mockImplementation(async (ids: string[]) => {
      if (ids[0] === 'lake-x') throw new Error('mongo blip');
      return {};
    });

    const summary = await runDueResearchSchedules(adapters);

    expect(runs.createRun).toHaveBeenCalledWith(expect.objectContaining({ configId: 'healthy' }));
    expect(summary).toEqual({ claimed: 2, started: 1, skipped: 0, failed: 1 });
  });

  // claimDueConfigs filters only on cadence/nextRunAt, so an archived (or deleted) lake's config
  // stays claimable until the lake's hard purge - the scheduler itself must not spend on it.
  it('skips an archived lake, writing no run and spending nothing', async () => {
    const { adapters, configs, runs, enqueue } = makeAdapters({
      lakes: { 'lake-1': lakeFor('lake-1', 'archived') },
    });

    const summary = await runDueResearchSchedules(adapters);

    expect(runs.createRun).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(configs.recordScheduleOutcome).toHaveBeenCalledWith(
      'config-1',
      'daily',
      { outcome: 'skipped', at: NOW, reason: 'lake_inactive' },
      new Date('2026-03-11T09:00:00.000Z')
    );
    expect(summary.skipped).toBe(1);
  });

  it('logs rather than throws when the outcome cannot be recorded', async () => {
    const recordScheduleOutcome = vi.fn(async () => {
      throw new Error('write failed');
    });
    const { adapters, logger } = makeAdapters({ recordScheduleOutcome });

    await expect(runDueResearchSchedules(adapters)).resolves.toMatchObject({ started: 1 });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('could not record'), expect.any(Error));
  });

  // A broke owner is a spend rail, not a fault: the tick must record a skip (and retry within the
  // hour), exactly as it does for a lake that is busy - a `failed` tick would alarm on a condition
  // that simply clears when someone tops the balance up.
  it('skips and retries within the hour when the owner cannot cover the run ceiling', async () => {
    areCreditsEnforcedMock.mockResolvedValue(true);
    const { adapters, configs, runs, enqueue } = makeAdapters({ ownerCredits: 0 });

    const summary = await runDueResearchSchedules(adapters);

    expect(runs.createRun).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(configs.recordScheduleOutcome).toHaveBeenCalledWith(
      'config-1',
      'daily',
      { outcome: 'skipped', at: NOW, reason: 'insufficient_credits' },
      new Date(NOW.getTime() + RESEARCH_SCHEDULE_RETRY_MS)
    );
    expect(summary).toEqual({ claimed: 1, started: 0, skipped: 1, failed: 0 });
  });

  // A paused owner is a skip, not a fault, for the same reason as a broke one: it clears when the
  // pause is lifted, and the next tick within the hour picks the schedule back up.
  it('skips and retries within the hour when spending is paused for the owner', async () => {
    const { adapters, configs, runs, enqueue } = makeAdapters({ freeze: { scopeType: 'User', frozenAt: NOW } });

    const summary = await runDueResearchSchedules(adapters);

    expect(runs.createRun).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(configs.recordScheduleOutcome).toHaveBeenCalledWith(
      'config-1',
      'daily',
      { outcome: 'skipped', at: NOW, reason: 'spend_frozen' },
      new Date(NOW.getTime() + RESEARCH_SCHEDULE_RETRY_MS)
    );
    expect(summary).toEqual({ claimed: 1, started: 0, skipped: 1, failed: 0 });
  });

  // A platform lake over budget is a skip like any other spend rail: it clears when the UTC month
  // rolls over or an admin raises the budget, so a failed tick would alarm on a normal condition.
  it('skips and retries within the hour when a platform lake is over its monthly budget', async () => {
    const lake = { id: 'lake-1', status: 'active', ownerKind: 'platform', researchBudgetMonthlyUsd: 1 };
    const { adapters, configs, runs, enqueue } = makeAdapters({ lakes: { 'lake-1': lake } });
    Object.assign(runs, {
      listBudgetLedgerRows: vi.fn(async () => [
        { status: 'completed', createdAt: NOW, spentMicroUsd: 990_000, costCeilingMicroUsd: 50_000 },
      ]),
    });
    Object.assign(adapters.db, {
      adminSettings: { findAll: vi.fn(async () => []), findBySettingNames: vi.fn(async () => []) },
    });

    const summary = await runDueResearchSchedules(adapters);

    expect(runs.createRun).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(configs.recordScheduleOutcome).toHaveBeenCalledWith(
      'config-1',
      'daily',
      { outcome: 'skipped', at: NOW, reason: 'platform_budget_exhausted' },
      new Date(NOW.getTime() + RESEARCH_SCHEDULE_RETRY_MS)
    );
    expect(summary).toEqual({ claimed: 1, started: 0, skipped: 1, failed: 0 });
  });
});
