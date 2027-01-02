import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IDataLakeDocument, IDataLakeResearchConfigDocument } from '@bike4mind/common';
import { getQuestErrorCode, usdToCredits } from '@bike4mind/common';
import { BadRequestError, ForbiddenError } from '@bike4mind/utils';
import type { LakeGrant, ManageActor } from '../dataLakeService/manageRule';

// The pre-flight keys off `enforceCredits` alone; pin it rather than standing up the settings cache.
// The gate itself is covered by isOperationalBillingEnabled.test.ts.
const { areCreditsEnforcedMock } = vi.hoisted(() => ({ areCreditsEnforcedMock: vi.fn() }));
vi.mock('../billing/isOperationalBillingEnabled', () => ({
  areCreditsEnforced: (...args: unknown[]) => areCreditsEnforcedMock(...args),
}));

import {
  isResearchRunBudgetRefusal,
  isResearchRunCreditRefusal,
  isResearchRunRefusal,
  RESEARCH_RUNS_PER_LAKE_PER_DAY,
  startResearchRun,
  type StartResearchRunAdapters,
} from './startResearchRun';

const LAKE = 'lake-1';
const ACTOR = 'user-1';
const NOW = new Date('2026-03-01T12:00:00.000Z');

/** No caller wires a grant repo of its own anymore - the route's gate loads grants once and
 * passes them straight in, so every test here supplies them the same way. */
const NO_GRANTS: LakeGrant[] = [];

const lake = (overrides: Partial<IDataLakeDocument> = {}) =>
  ({ id: LAKE, createdByUserId: ACTOR, ...overrides }) as IDataLakeDocument;
const actor = (userId: string = ACTOR): ManageActor => ({ userId, isAdmin: false, administeredOrgIds: [] });
const onDemand = (userId: string = ACTOR, grants: readonly LakeGrant[] = NO_GRANTS) =>
  ({ trigger: 'on_demand', actor: actor(userId), grants }) as const;
const PERIODIC = { trigger: 'periodic' } as const;

const storedConfig = (overrides: Partial<IDataLakeResearchConfigDocument> = {}) =>
  ({
    id: 'config-1',
    dataLakeId: LAKE,
    name: 'Weekly sweep',
    trigger: 'on_demand',
    createdByUserId: ACTOR,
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

const makeAdapters = (
  overrides: {
    config?: IDataLakeResearchConfigDocument | null;
    active?: number;
    startedToday?: number;
    startedManual?: number;
    startedScheduled?: number;
    activeTrigger?: 'on_demand' | 'periodic' | null;
    owner?: {
      id: string;
      currentCredits?: number;
      organizationId?: string | null;
      isBanned?: boolean;
      disputePending?: boolean;
    } | null;
    organization?: { id: string; currentCredits?: number } | null;
    memberOrgIds?: string[];
    freeze?: { scopeType: 'User' | 'Organization' | 'apiKey'; frozenAt: Date } | null;
  } = {}
) => {
  const configs = {
    findByIdInLake: vi.fn(async () => (overrides.config === undefined ? storedConfig() : overrides.config)),
    recordRunStarted: vi.fn(async () => {}),
    pauseSchedule: vi.fn(async () => {}),
  };
  const runs = {
    createRun: vi.fn(async (input: unknown) => ({ id: 'run-1', ...(input as object) })),
    countActiveByLake: vi.fn(async () => overrides.active ?? 0),
    countStartedSince: vi.fn(async (_lake: string, _since: Date, triggers?: readonly string[]) => {
      if (triggers?.includes('on_demand')) return overrides.startedManual ?? overrides.startedToday ?? 0;
      if (triggers) return overrides.startedScheduled ?? overrides.startedToday ?? 0;
      return overrides.startedToday ?? 0;
    }),
    findActiveRunTrigger: vi.fn(async () => overrides.activeTrigger ?? 'on_demand'),
  };
  const record = vi.fn(async () => undefined);
  const users = { findById: vi.fn(async () => (overrides.owner === undefined ? fundedOwner() : overrides.owner)) };
  const organizations = {
    findById: vi.fn(async () => (overrides.organization === undefined ? null : overrides.organization)),
    findMembershipOrgIds: vi.fn(async () => overrides.memberOrgIds ?? ['org-1']),
  };
  const spendFreezes = { findActiveForSubject: vi.fn(async () => overrides.freeze ?? null) };
  const adapters = {
    db: {
      dataLakeResearchConfigs: configs,
      dataLakeResearchRuns: runs,
      lakeConfigChangeEvents: { record },
      adminSettings: {},
      users,
      organizations,
      spendFreezes,
    },
    now: () => NOW,
  } as unknown as StartResearchRunAdapters;
  return { adapters, configs, runs, record, users, organizations, spendFreezes };
};

/** Comfortably more than the default $0.05 ceiling is worth, so the pre-flight passes. */
const fundedOwner = (overrides: Record<string, unknown> = {}) => ({
  id: ACTOR,
  currentCredits: 1_000_000,
  organizationId: null,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  // Billing on by default: the pre-flight tests below turn it off explicitly, and every other test
  // in this file would otherwise be asserting the ungated behaviour this change exists to remove.
  areCreditsEnforcedMock.mockResolvedValue(true);
});

describe('startResearchRun', () => {
  it('queues a run carrying a normalized snapshot of the configuration levers', async () => {
    const { adapters, runs } = makeAdapters();

    const run = await startResearchRun('config-1', lake(), onDemand(), adapters);

    expect(run.id).toBe('run-1');
    expect(runs.createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        dataLakeId: LAKE,
        configId: 'config-1',
        trigger: 'on_demand',
        startedByUserId: ACTOR,
        // Queued, not started: the worker stamps startedAt when it claims the row.
        startedAt: null,
        completedAt: null,
      })
    );
  });

  // The snapshot is what the loop executes AND what the run reports it ran with; copying the stored
  // values raw would make those two disagree for any config written before a bound tightened.
  it('re-clamps the snapshot rather than copying stored values raw', async () => {
    const { adapters, runs } = makeAdapters({ config: storedConfig({ maxResults: 9_999, minRelevance: 7 }) });

    await startResearchRun('config-1', lake(), onDemand(), adapters);

    expect(runs.createRun.mock.calls[0][0].levers).toMatchObject({ maxResults: 50, minRelevance: 1 });
  });

  it('stamps the configuration only after the run row exists', async () => {
    const { adapters, configs, runs } = makeAdapters();

    await startResearchRun('config-1', lake(), onDemand(), adapters);

    expect(configs.recordRunStarted).toHaveBeenCalledWith('config-1', NOW);
    expect(runs.createRun.mock.invocationCallOrder[0]).toBeLessThan(
      configs.recordRunStarted.mock.invocationCallOrder[0]
    );
  });

  it('404s on a configuration that is not in this lake', async () => {
    const { adapters, runs } = makeAdapters({ config: null });
    await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toThrow(/not found/);
    expect(runs.createRun).not.toHaveBeenCalled();
  });

  it('refuses a periodic start on a paused config, but still runs it on demand', async () => {
    const { adapters, runs } = makeAdapters({ config: storedConfig({ schedulePaused: true }) });

    await expect(startResearchRun('config-1', lake(), { trigger: 'periodic' }, adapters)).rejects.toMatchObject({
      reason: 'schedule_paused',
    });
    expect(runs.createRun).not.toHaveBeenCalled();

    await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).resolves.toMatchObject({ id: 'run-1' });
  });

  describe('who pays', () => {
    const org = { id: 'org-1', currentCredits: 1_000_000 };

    it.each([
      ['the account stored on the schedule', { payerOrganizationId: 'org-1' }, null, 'org-1'],
      ['personal credits stored on the schedule', { payerOrganizationId: null }, 'org-1', null],
      ["the owner's saved payer for a schedule stored without one", {}, 'org-1', 'org-1'],
    ])('bills a scheduled run to %s', async (_label, stored, saved, expected) => {
      const { adapters, runs } = makeAdapters({
        config: storedConfig(stored),
        owner: fundedOwner({ organizationId: saved }),
        organization: org,
      });
      await startResearchRun('config-1', lake(), PERIODIC, adapters);
      expect(runs.createRun.mock.calls[0][0]).toMatchObject({ payerOrganizationId: expected });
    });

    it.each([
      ['payer', { payerOrganizationId: 'org-1' }],
      ['working organization', { payerOrganizationId: null, workingOrganizationId: 'org-1' }],
    ])('pauses a schedule whose owner left its %s, and starts nothing', async (_label, stored) => {
      const { adapters, configs, runs, record } = makeAdapters({
        config: storedConfig(stored),
        owner: fundedOwner(),
        memberOrgIds: [],
      });
      await expect(startResearchRun('config-1', lake(), PERIODIC, adapters)).rejects.toMatchObject({
        reason: 'schedule_paused',
      });
      expect(configs.pauseSchedule).toHaveBeenCalledExactlyOnceWith('config-1', LAKE);
      expect(record).toHaveBeenCalledOnce();
      expect(runs.createRun).not.toHaveBeenCalled();
    });

    it('runs on demand on the account the owner selected, and refuses one they do not belong to', async () => {
      const { adapters, runs } = makeAdapters({ owner: fundedOwner(), organization: org });
      await startResearchRun('config-1', lake(), { ...onDemand(), payerOrganizationId: 'org-1' }, adapters);
      expect(runs.createRun.mock.calls[0][0]).toMatchObject({ payerOrganizationId: 'org-1' });
      await expect(
        startResearchRun('config-1', lake(), { ...onDemand(), payerOrganizationId: 'org-2' }, adapters)
      ).rejects.toThrow(/do not belong/);
      expect(runs.createRun).toHaveBeenCalledOnce();
    });
  });

  it('refuses a second concurrent run for the same lake', async () => {
    const { adapters, runs } = makeAdapters({ active: 1 });
    await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toThrow(/already in progress/);
    expect(runs.createRun).not.toHaveBeenCalled();
  });

  // Checked first because it catches the common mistake (a double-clicked Run button) and deserves
  // the clearer of the two messages.
  it('reports the concurrency guard ahead of the daily cap when both would fire', async () => {
    const { adapters } = makeAdapters({ active: 1, startedToday: RESEARCH_RUNS_PER_LAKE_PER_DAY });
    await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toThrow(/already in progress/);
  });

  it('refuses once the lake has hit its daily cap', async () => {
    const { adapters, runs } = makeAdapters({ startedToday: RESEARCH_RUNS_PER_LAKE_PER_DAY });
    await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toThrow(/already started/);
    expect(runs.createRun).not.toHaveBeenCalled();
  });

  it('names the capped trigger class in the refusal', async () => {
    const manual = makeAdapters({ startedManual: RESEARCH_RUNS_PER_LAKE_PER_DAY, startedScheduled: 0 });
    await expect(startResearchRun('config-1', lake(), onDemand(), manual.adapters)).rejects.toThrow(
      `${RESEARCH_RUNS_PER_LAKE_PER_DAY} manual research runs in the last 24 hours`
    );

    const scheduled = makeAdapters({ startedScheduled: RESEARCH_RUNS_PER_LAKE_PER_DAY, startedManual: 0 });
    await expect(startResearchRun('config-1', lake(), PERIODIC, scheduled.adapters)).rejects.toThrow(
      `${RESEARCH_RUNS_PER_LAKE_PER_DAY} scheduled research runs in the last 24 hours`
    );
  });

  // Run now on a scheduled config is still a person pressing a button, so the run records how it
  // started rather than copying the config's trigger.
  it('records the trigger and starter of this run, not of the config', async () => {
    const { adapters, runs } = makeAdapters({ config: storedConfig({ trigger: 'periodic', cadence: 'daily' }) });

    await startResearchRun('config-1', lake(), onDemand(), adapters);
    expect(runs.createRun.mock.calls[0][0]).toMatchObject({ trigger: 'on_demand', startedByUserId: ACTOR });

    await startResearchRun('config-1', lake(), PERIODIC, adapters);
    expect(runs.createRun.mock.calls[1][0]).toMatchObject({ trigger: 'periodic', startedByUserId: null });
  });

  it('records the key that started an on-demand run, and none for a scheduled run', async () => {
    const { adapters, runs } = makeAdapters();

    await startResearchRun('config-1', lake(), { ...onDemand(), apiKeyId: 'key-1' }, adapters);
    expect(runs.createRun.mock.calls[0][0]).toMatchObject({ apiKeyId: 'key-1' });

    await startResearchRun('config-1', lake(), onDemand(), adapters);
    expect(runs.createRun.mock.calls[1][0]).toMatchObject({ apiKeyId: null });

    await startResearchRun('config-1', lake(), PERIODIC, adapters);
    expect(runs.createRun.mock.calls[2][0]).toMatchObject({ apiKeyId: null });
  });

  // The scheduler reads the reason to decide between "skip and retry soon" and "failed".
  it('names the rail that refused the start', async () => {
    const busy = makeAdapters({ active: 1 });
    await expect(startResearchRun('config-1', lake(), onDemand(), busy.adapters)).rejects.toMatchObject({
      reason: 'run_in_progress',
    });

    const capped = makeAdapters({ startedToday: RESEARCH_RUNS_PER_LAKE_PER_DAY });
    const refusal = await startResearchRun('config-1', lake(), onDemand(), capped.adapters).catch(e => e);
    expect(refusal).toBeInstanceOf(BadRequestError);
    expect(isResearchRunRefusal(refusal)).toBe(true);
    expect(refusal.reason).toBe('daily_cap');
  });

  it('counts the daily cap over a rolling 24 hours from now', async () => {
    const { adapters, runs } = makeAdapters();
    await startResearchRun('config-1', lake(), onDemand(), adapters);
    expect(runs.countStartedSince).toHaveBeenCalledWith(LAKE, new Date('2026-02-28T12:00:00.000Z'), ['on_demand']);
  });

  it('lets a manual run start after 25 scheduled runs, and refuses after 25 manual runs', async () => {
    const afterScheduled = makeAdapters({ startedScheduled: RESEARCH_RUNS_PER_LAKE_PER_DAY, startedManual: 0 });
    await expect(startResearchRun('config-1', lake(), onDemand(), afterScheduled.adapters)).resolves.toBeDefined();

    const afterManual = makeAdapters({ startedManual: RESEARCH_RUNS_PER_LAKE_PER_DAY, startedScheduled: 0 });
    await expect(startResearchRun('config-1', lake(), onDemand(), afterManual.adapters)).rejects.toMatchObject({
      reason: 'daily_cap',
    });
  });

  it('counts a periodic start against the scheduled budget only', async () => {
    const { adapters, runs } = makeAdapters({ startedManual: RESEARCH_RUNS_PER_LAKE_PER_DAY, startedScheduled: 0 });
    await startResearchRun('config-1', lake(), { trigger: 'periodic' }, adapters);
    expect(runs.countStartedSince).toHaveBeenCalledWith(LAKE, new Date('2026-02-28T12:00:00.000Z'), [
      'periodic',
      'scheduled',
    ]);
  });

  it('says a scheduled run is in progress when Run now is blocked by one', async () => {
    const { adapters } = makeAdapters({ active: 1, activeTrigger: 'periodic' });
    await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toMatchObject({
      reason: 'run_in_progress',
      message: 'A scheduled run is in progress. Run now again when it finishes.',
    });
  });

  it('keeps the generic in-progress message when the active run is manual', async () => {
    const { adapters } = makeAdapters({ active: 1, activeTrigger: 'on_demand' });
    await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toMatchObject({
      reason: 'run_in_progress',
      message: 'A research run is already in progress for this data lake',
    });
  });

  describe('balance pre-flight', () => {
    // The whole point of the change: a manager with no credits can no longer start a run that the
    // platform pays for. Refused BEFORE the row exists, so a retry finds no orphan run.
    it('refuses to start when the owner cannot cover the run ceiling, creating no run', async () => {
      const { adapters, runs } = makeAdapters({ owner: fundedOwner({ currentCredits: 0 }) });

      const refusal = await startResearchRun('config-1', lake(), onDemand(), adapters).catch(e => e);

      expect(runs.createRun).not.toHaveBeenCalled();
      // A 422 tagged `insufficient_credits`, the classifier the web UI's Add Credits CTA keys on.
      expect(getQuestErrorCode(refusal)).toBe('insufficient_credits');
      expect(isResearchRunCreditRefusal(refusal)).toBe(true);
    });

    it('charges the ceiling, not the expected spend, and rejects a balance one credit short of it', async () => {
      const ceilingMicroUsd = 5_000_000; // $5.00 - the max ceiling
      const required = usdToCredits(ceilingMicroUsd / 1_000_000);
      const { adapters, runs } = makeAdapters({
        config: storedConfig({ costCeilingMicroUsd: ceilingMicroUsd }),
        owner: fundedOwner({ currentCredits: required - 1 }),
      });

      await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toThrow(/credits/);
      expect(runs.createRun).not.toHaveBeenCalled();
    });

    it('starts the run when the balance exactly covers the ceiling', async () => {
      const ceilingMicroUsd = 50_000;
      const { adapters, runs } = makeAdapters({
        owner: fundedOwner({ currentCredits: usdToCredits(ceilingMicroUsd / 1_000_000) }),
      });

      await startResearchRun('config-1', lake(), onDemand(), adapters);

      expect(runs.createRun).toHaveBeenCalled();
    });

    // Same holder the settlement charges (deductCreditsWithOrgSupport), so the check and the charge
    // cannot disagree about who pays: a flush owner does not vouch for a broke org.
    it("checks the owner's organization pool when they belong to one", async () => {
      const { adapters, runs, organizations } = makeAdapters({
        owner: fundedOwner({ organizationId: 'org-1' }),
        organization: { id: 'org-1', currentCredits: 0 },
      });

      await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toThrow(/organization/);
      expect(organizations.findById).toHaveBeenCalledWith('org-1');
      expect(runs.createRun).not.toHaveBeenCalled();
    });

    // The pre-flight and the settlement key off the same switch (enforceCredits): a deployment that
    // does not meter credits must not start refusing research it would never charge for.
    it('does not refuse when credits are not enforced on this deployment', async () => {
      areCreditsEnforcedMock.mockResolvedValue(false);
      const { adapters, runs, users } = makeAdapters({ owner: fundedOwner({ currentCredits: 0 }) });

      await startResearchRun('config-1', lake(), onDemand(), adapters);

      expect(runs.createRun).toHaveBeenCalled();
      // Read only for the account-state gate; no organization pool is consulted.
      expect(users.findById).toHaveBeenCalledOnce();
    });

    it.each([
      ['banned', { isBanned: true }],
      ['dispute-pending', { disputePending: true }],
    ])('refuses a %s owner before a run row exists, even with credits off', async (_label, state) => {
      areCreditsEnforcedMock.mockResolvedValue(false);
      const { adapters, runs } = makeAdapters({ owner: fundedOwner(state) });

      await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toBeInstanceOf(ForbiddenError);
      expect(runs.createRun).not.toHaveBeenCalled();
    });

    it('refuses a frozen owner with 403 spend_frozen before a run row exists, even with credits off', async () => {
      areCreditsEnforcedMock.mockResolvedValue(false);
      const { adapters, runs, spendFreezes } = makeAdapters({
        owner: fundedOwner({ organizationId: 'org-1' }),
        freeze: { scopeType: 'Organization', frozenAt: NOW },
      });

      const refusal = await startResearchRun('config-1', lake(), PERIODIC, adapters).catch(e => e);

      expect(refusal).toBeInstanceOf(ForbiddenError);
      expect(getQuestErrorCode(refusal)).toBe('spend_frozen');
      expect(spendFreezes.findActiveForSubject).toHaveBeenCalledWith({ userId: ACTOR, organizationId: 'org-1' });
      expect(runs.createRun).not.toHaveBeenCalled();
    });

    it('propagates a freeze read error rather than starting the run', async () => {
      const { adapters, runs, spendFreezes } = makeAdapters();
      spendFreezes.findActiveForSubject.mockRejectedValue(new Error('db down'));

      await expect(startResearchRun('config-1', lake(), onDemand(), adapters)).rejects.toThrow('db down');
      expect(runs.createRun).not.toHaveBeenCalled();
    });

    // No owner means nothing can be billed, the same reason assertOwnerHasCredits throws on a null
    // owner rather than passing.
    it('refuses when the lake owner cannot be resolved', async () => {
      const { adapters, runs } = makeAdapters({ owner: null });

      const refusal = await startResearchRun('config-1', lake(), onDemand(), adapters).catch(e => e);

      expect(getQuestErrorCode(refusal)).toBe('insufficient_credits');
      expect(runs.createRun).not.toHaveBeenCalled();
    });
  });

  // Starting a research run left no trace in the lake's History tab.
  it('records a start-research-run history event naming the configuration', async () => {
    const { adapters, record } = makeAdapters();

    await startResearchRun('config-1', lake(), onDemand(), adapters);

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        principalId: ACTOR,
        dataLakeId: LAKE,
        action: 'start-research-run',
        changes: [{ field: 'researchRun', kind: 'literal', after: 'started: coastal erosion (run run-1)' }],
      })
    );
  });

  // Follow-up: pinned so a regression back to an internal re-fetch (which silently returns
  // [] without a wired grant repo) fails loudly instead of quietly mis-stamping every curator.
  it('records the manage rung the passed-in grants actually authorize, not `system`', async () => {
    const { adapters, record } = makeAdapters();
    const curatorGrants: LakeGrant[] = [{ principalType: 'user', principalId: 'curator-1', role: 'curator' }];

    await startResearchRun('config-1', lake(), onDemand('curator-1', curatorGrants), adapters);

    expect(record).toHaveBeenCalledWith(expect.objectContaining({ manageRung: 'grant-curator' }));
  });

  // A periodic start has no caller behind it at all, so its History row must not be attributed to
  // whichever user happens to share an empty id - it is stamped explicitly, the same way
  // `recordResearchRunOutcome` stamps its own periodic-safe path.
  it('records a periodic start under the system rung, with no principal', async () => {
    const { adapters, record } = makeAdapters();

    await startResearchRun('config-1', lake(), PERIODIC, adapters);

    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ manageRung: 'system', principalKind: 'system', action: 'start-research-run' })
    );
  });

  describe('platform lake', () => {
    const PRINCIPAL_LAKE = () => lake({ ownerKind: 'platform' });

    const platformAdapters = (ledger: Array<Record<string, unknown>> = [], budgetUsd?: string) => {
      const made = makeAdapters();
      const listBudgetLedgerRows = vi.fn(async () => ledger);
      (made.runs as Record<string, unknown>).listBudgetLedgerRows = listBudgetLedgerRows;
      (made.adapters.db as unknown as Record<string, unknown>).adminSettings = {
        findAll: vi.fn(async () => []),
        findBySettingNames: vi.fn(async () =>
          budgetUsd === undefined
            ? []
            : [{ settingName: 'platformLakeResearchBudgetMonthlyUsdDefault', settingValue: budgetUsd }]
        ),
      };
      return { ...made, listBudgetLedgerRows };
    };

    it('starts a run under budget without reading the creator, the freeze or the balance', async () => {
      const { adapters, runs, users, organizations, spendFreezes, listBudgetLedgerRows } = platformAdapters([
        { status: 'completed', createdAt: NOW, spentMicroUsd: 1_000_000, costCeilingMicroUsd: 5_000_000 },
      ]);

      const run = await startResearchRun('config-1', PRINCIPAL_LAKE(), PERIODIC, adapters);

      expect(run.id).toBe('run-1');
      expect(listBudgetLedgerRows).toHaveBeenCalledWith(LAKE, new Date('2026-03-01T00:00:00.000Z'), undefined);
      expect(users.findById).not.toHaveBeenCalled();
      expect(organizations.findById).not.toHaveBeenCalled();
      expect(spendFreezes.findActiveForSubject).not.toHaveBeenCalled();
      expect(areCreditsEnforcedMock).not.toHaveBeenCalled();
      expect(runs.createRun).toHaveBeenCalledTimes(1);
    });

    it('does not refuse a platform lake whose creator is blocked or broke', async () => {
      const { adapters, users } = platformAdapters();
      users.findById.mockResolvedValue(fundedOwner({ isBanned: true, currentCredits: 0 }) as never);

      await expect(startResearchRun('config-1', PRINCIPAL_LAKE(), onDemand(), adapters)).resolves.toBeTruthy();
      expect(users.findById).not.toHaveBeenCalled();
    });

    it('refuses with 422 platform_budget_exhausted when spend plus the ceiling passes the budget, and writes no run', async () => {
      // Default $50 budget; $49.99 spent plus the config's $0.05 ceiling is over.
      const { adapters, runs, users } = platformAdapters([
        { status: 'completed', createdAt: NOW, spentMicroUsd: 49_990_000, costCeilingMicroUsd: 5_000_000 },
      ]);

      const refusal = await startResearchRun('config-1', PRINCIPAL_LAKE(), PERIODIC, adapters).catch(e => e);

      expect(isResearchRunBudgetRefusal(refusal)).toBe(true);
      expect(isResearchRunCreditRefusal(refusal)).toBe(false);
      expect(refusal.additionalInfo).toEqual({ errorCode: 'platform_budget_exhausted' });
      expect(runs.createRun).not.toHaveBeenCalled();
      expect(users.findById).not.toHaveBeenCalled();
    });

    it("uses the lake's own budget over the admin default", async () => {
      const { adapters } = platformAdapters([
        { status: 'completed', createdAt: NOW, spentMicroUsd: 1_000_000, costCeilingMicroUsd: 5_000_000 },
      ]);

      await expect(
        startResearchRun('config-1', lake({ ownerKind: 'platform', researchBudgetMonthlyUsd: 1 }), PERIODIC, adapters)
      ).rejects.toSatisfy(isResearchRunBudgetRefusal);
    });

    it('leaves a lake without ownerKind on the creator pre-flight, never the budget', async () => {
      const { adapters, listBudgetLedgerRows, users } = platformAdapters();

      await startResearchRun('config-1', lake(), PERIODIC, adapters);

      expect(listBudgetLedgerRows).not.toHaveBeenCalled();
      expect(users.findById).toHaveBeenCalledWith(ACTOR);
    });
  });
});
