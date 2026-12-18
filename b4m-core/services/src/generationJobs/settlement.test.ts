import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditHolderType, type CompletionRunAttribution, type IGenerationJobDocument } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import type { CreditHold, CreditHoldAdapters, CreditLedgerEntry } from '../creditService/creditHold';
import { createFakeRunBudget } from './__test__/fakeRunBudget';
import { releaseJobHold, settleJobHold, type JobSettlementDeps } from './settlement';

vi.mock('../creditService/creditHold', () => ({
  releaseCreditHold: vi.fn(async () => undefined),
  settleCreditHold: vi.fn(async (_hold: unknown, charged: number) => charged),
}));
import { releaseCreditHold, settleCreditHold } from '../creditService/creditHold';

const logger = new Logger({ metadata: { test: 'settlement' } });
const run: CompletionRunAttribution = { runId: 'run-1', role: 'worker', purpose: 'tool', taskId: 'task-1' };
const creditHold: CreditHold = {
  ownerId: 'u1',
  ownerType: CreditHolderType.User,
  userId: 'u1',
  organizationId: null,
  reservedCredits: 300,
  balanceAfterHold: 700,
};
const entry = { type: 'generic_usage', model: 'test-video' } as unknown as CreditLedgerEntry;

const job = (overrides: Partial<IGenerationJobDocument> = {}) =>
  ({ id: 'job-1', kind: 'video', creditHold, ...overrides }) as IGenerationJobDocument;

const makeDeps = (budget?: ReturnType<typeof createFakeRunBudget>) => {
  const deps: JobSettlementDeps = {
    repository: { recordSettlement: vi.fn(async () => undefined) },
    credits: {} as CreditHoldAdapters,
    logger,
    ...(budget && { runBudget: budget.adapters }),
  };
  return deps;
};

const claimed = () => {
  const budget = createFakeRunBudget();
  budget.state.committedCredits = 300;
  return budget;
};

beforeEach(() => vi.clearAllMocks());

describe('settleJobHold with a run claim', () => {
  it('releases the claim down to the charge and tags the ledger row with the run', async () => {
    const budget = claimed();
    const deps = makeDeps(budget);
    const charged = await settleJobHold(
      job({ run, runClaim: { runId: 'run-1', credits: 300 } }),
      { credits: 120, entry, featureLabel: 'video generation' },
      deps
    );
    expect(charged).toBe(120);
    expect(settleCreditHold).toHaveBeenCalledWith(creditHold, 120, { ...entry, run }, expect.anything(), deps.credits);
    expect(budget.adapters.release).toHaveBeenCalledWith({ runId: 'run-1', credits: 300 }, 120);
    expect(budget.state.committedCredits).toBe(120);
    expect(deps.repository.recordSettlement).toHaveBeenCalledWith('job-1', 120);
  });

  it('moves the credits, records the settlement and releases the claim in one transaction', async () => {
    const budget = claimed();
    const inTransaction: boolean[] = [];
    let open = false;
    vi.mocked(budget.adapters.transact).mockImplementation(async work => {
      open = true;
      try {
        return await work();
      } finally {
        open = false;
      }
    });
    vi.mocked(settleCreditHold).mockImplementationOnce(async (_hold, charged) => {
      inTransaction.push(open);
      return charged;
    });
    const deps = makeDeps(budget);
    vi.mocked(deps.repository.recordSettlement).mockImplementation(async () => {
      inTransaction.push(open);
    });
    vi.mocked(budget.adapters.release).mockImplementation(async () => {
      inTransaction.push(open);
    });

    await settleJobHold(
      job({ run, runClaim: { runId: 'run-1', credits: 300 } }),
      { credits: 120, entry, featureLabel: 'video generation' },
      deps
    );

    expect(budget.adapters.transact).toHaveBeenCalledTimes(1);
    expect(inTransaction).toEqual([true, true, true]);
    // Inside a transaction a failed ledger write must abort it, not be logged past.
    expect(vi.mocked(settleCreditHold).mock.calls[0][3]).toMatchObject({ throwOnWriteFailure: true });
  });

  it('rolls the settlement back when the claim release fails inside the transaction', async () => {
    const budget = claimed();
    const failure = new Error('run store down');
    const settled: number[] = [];
    // A transaction stand-in that undoes the settlement it ran when its work throws.
    vi.mocked(budget.adapters.transact).mockImplementation(async work => {
      const before = settled.length;
      try {
        return await work();
      } catch (error) {
        settled.length = before;
        throw error;
      }
    });
    vi.mocked(budget.adapters.release).mockRejectedValue(failure);
    const deps = makeDeps(budget);
    vi.mocked(deps.repository.recordSettlement).mockImplementation(async (_id: string, charged: number) => {
      settled.push(charged);
    });

    await expect(
      settleJobHold(
        job({ run, runClaim: { runId: 'run-1', credits: 300 } }),
        { credits: 120, entry, featureLabel: 'video generation' },
        deps
      )
    ).rejects.toBe(failure);
    expect(deps.repository.recordSettlement).toHaveBeenCalledWith('job-1', 120);
    expect(settled).toEqual([]);
    expect(budget.state.committedCredits).toBe(300);
  });

  it('tags an unbudgeted run on the ledger row without releasing anything or opening a transaction', async () => {
    const budget = createFakeRunBudget();
    const deps = makeDeps(budget);
    await settleJobHold(job({ run }), { credits: 120, entry, featureLabel: 'video generation' }, deps);
    expect(settleCreditHold).toHaveBeenCalledWith(creditHold, 120, { ...entry, run }, expect.anything(), deps.credits);
    expect(budget.adapters.release).not.toHaveBeenCalled();
    expect(budget.adapters.transact).not.toHaveBeenCalled();
  });

  it('is unchanged without a run', async () => {
    const budget = createFakeRunBudget();
    const deps = makeDeps(budget);
    await settleJobHold(job(), { credits: 120, entry, featureLabel: 'video generation' }, deps);
    expect(settleCreditHold).toHaveBeenCalledWith(creditHold, 120, entry, expect.anything(), deps.credits);
    expect(vi.mocked(settleCreditHold).mock.calls[0][3]).toMatchObject({ throwOnWriteFailure: false });
    expect(budget.adapters.release).not.toHaveBeenCalled();
    expect(budget.adapters.transact).not.toHaveBeenCalled();
  });
});

describe('settleJobHold per-key spend metering', () => {
  const keySpend = () => ({
    userApiKeys: {
      findSpendState: vi.fn(async () => null),
      incrementSpend: vi.fn(async () => undefined),
    },
    oauthGrants: {
      findSpendState: vi.fn(async () => null),
      findSpendStateById: vi.fn(async () => null),
      incrementMonthlySpend: vi.fn(async () => undefined),
      incrementMonthlySpendById: vi.fn(async () => undefined),
    },
  });

  it("meters the charged amount against the job's API key after the settle", async () => {
    const meter = keySpend();
    const deps = { ...makeDeps(), keySpend: meter };
    vi.mocked(deps.repository.recordSettlement).mockImplementation(async () => {
      expect(meter.userApiKeys.incrementSpend).not.toHaveBeenCalled();
    });
    const charged = await settleJobHold(
      job({ apiKeyId: 'key-1' }),
      { credits: 120, entry, featureLabel: 'video generation' },
      deps
    );
    expect(charged).toBe(120);
    expect(meter.userApiKeys.incrementSpend).toHaveBeenCalledExactlyOnceWith('key-1', 120, expect.any(String));
  });

  it('meters what the hold settled, not what was asked for', async () => {
    const meter = keySpend();
    vi.mocked(settleCreditHold).mockResolvedValueOnce(80);
    await settleJobHold(
      job({ apiKeyId: 'key-1' }),
      { credits: 120, entry, featureLabel: 'video generation' },
      { ...makeDeps(), keySpend: meter }
    );
    expect(meter.userApiKeys.incrementSpend).toHaveBeenCalledWith('key-1', 80, expect.any(String));
  });

  it('does not meter a job with no API key', async () => {
    const meter = keySpend();
    await settleJobHold(
      job(),
      { credits: 120, entry, featureLabel: 'video generation' },
      { ...makeDeps(), keySpend: meter }
    );
    expect(meter.userApiKeys.incrementSpend).not.toHaveBeenCalled();
  });

  it('does not meter a job that had no hold to settle', async () => {
    const meter = keySpend();
    await settleJobHold(
      job({ apiKeyId: 'key-1', creditHold: undefined }),
      { credits: 120, entry, featureLabel: 'video generation' },
      { ...makeDeps(), keySpend: meter }
    );
    expect(meter.userApiKeys.incrementSpend).not.toHaveBeenCalled();
  });

  it('settles without metering when no meter is wired', async () => {
    const charged = await settleJobHold(
      job({ apiKeyId: 'key-1' }),
      { credits: 120, entry, featureLabel: 'video generation' },
      makeDeps()
    );
    expect(charged).toBe(120);
  });

  it('still returns the charge when the meter write fails', async () => {
    const meter = keySpend();
    meter.userApiKeys.incrementSpend.mockRejectedValueOnce(new Error('db down'));
    const charged = await settleJobHold(
      job({ apiKeyId: 'key-1' }),
      { credits: 120, entry, featureLabel: 'video generation' },
      { ...makeDeps(), keySpend: meter }
    );
    expect(charged).toBe(120);
  });
});

describe('releaseJobHold with a run claim', () => {
  it('returns the whole claim with the hold', async () => {
    const budget = claimed();
    const deps = makeDeps(budget);
    await releaseJobHold(job({ run, runClaim: { runId: 'run-1', credits: 300 } }), deps);
    expect(releaseCreditHold).toHaveBeenCalledWith(creditHold, deps.credits);
    expect(budget.adapters.release).toHaveBeenCalledWith({ runId: 'run-1', credits: 300 }, 0);
    expect(budget.state.committedCredits).toBe(0);
    expect(deps.repository.recordSettlement).toHaveBeenCalledWith('job-1', 0);
    expect(budget.adapters.transact).toHaveBeenCalledTimes(1);
  });

  it('keeps the hold when the claim release fails, since the transaction rolls both back', async () => {
    const budget = claimed();
    const failure = new Error('run store down');
    vi.mocked(budget.adapters.release).mockRejectedValue(failure);
    const deps = makeDeps(budget);
    await expect(releaseJobHold(job({ run, runClaim: { runId: 'run-1', credits: 300 } }), deps)).rejects.toBe(failure);
    expect(budget.adapters.transact).toHaveBeenCalledTimes(1);
    expect(budget.state.committedCredits).toBe(300);
  });

  it('reports a claim it cannot release when no run budget is wired', async () => {
    const deps = makeDeps();
    const error = vi.spyOn(logger, 'error');
    await releaseJobHold(job({ run, runClaim: { runId: 'run-1', credits: 300 } }), deps);
    expect(error).toHaveBeenCalledWith('generation_job_run_claim_release_failed', expect.anything());
    expect(deps.repository.recordSettlement).toHaveBeenCalledWith('job-1', 0);
  });
});
