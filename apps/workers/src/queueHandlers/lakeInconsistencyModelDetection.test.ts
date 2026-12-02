import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ModelBackend, CreditHolderType, type IUsageEventInput, type ModelInfo } from '@bike4mind/common';
import { withMeteredCompletion, type CompletionMeter } from '@bike4mind/services/billing/completionMeter';

const h = vi.hoisted(() => ({
  getSettingsValue: vi.fn(),
  findById: vi.fn(),
  claimModelInconsistencyRun: vi.fn(),
  releaseModelInconsistencyRun: vi.fn(),
  detectLakeInconsistenciesModel: vi.fn(),
  recordLakeFindings: vi.fn(),
  getEffectiveLLMApiKeys: vi.fn(),
  listGrantsByLake: vi.fn(),
  findUserById: vi.fn(),
  createCompletionMeter: vi.fn(),
  createModelAdmission: vi.fn(),
  assertModel: vi.fn(),
  createUsageStore: vi.fn(),
  findOrganization: vi.fn(),
  recordUsage: vi.fn<(event: IUsageEventInput) => Promise<null>>(),
  findSpendFreeze: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
  // Stand-in for the detector's class; the handler must match it through dataLakeService.
  ContradictionSettlementError: class ContradictionSettlementError extends Error {
    constructor(cause: unknown) {
      super('Could not settle the model contradiction pass reservation', { cause });
    }
  },
}));

vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  // Pass-through so the handler's own logic is what the tests exercise, with a logger it can call.
  dispatchWithLogger:
    (fn: (event: unknown, context: unknown, logger: unknown) => Promise<void>) => (event: unknown, context: unknown) =>
      fn(event, context, {
        updateMetadata: vi.fn(),
        info: h.loggerInfo,
        warn: h.loggerWarn,
        error: h.loggerError,
      }),
}));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createCompletionMeter: h.createCompletionMeter,
  createModelAdmission: h.createModelAdmission,
}));
vi.mock('@bike4mind/database/zero-credit-operational-usage', () => ({
  createBoundedZeroCreditOperationalUsageStore: h.createUsageStore,
}));
vi.mock('@bike4mind/services', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/services')>();
  return {
    ...actual,
    dataLakeService: {
      ...actual.dataLakeService,
      detectLakeInconsistenciesModel: h.detectLakeInconsistenciesModel,
      recordLakeFindings: h.recordLakeFindings,
      MODEL_INCONSISTENCY_DETECTOR: 'model',
      ContradictionSettlementError: h.ContradictionSettlementError,
    },
    apiKeyService: { getEffectiveLLMApiKeys: h.getEffectiveLLMApiKeys },
  };
});
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: { getSettingsValue: h.getSettingsValue },
  apiKeyRepository: {},
  dataLakeAccessGrantRepository: { listByLake: h.listGrantsByLake },
  dataLakeFindingRepository: {},
  dataLakeRepository: {
    findById: h.findById,
    claimModelInconsistencyRun: h.claimModelInconsistencyRun,
    releaseModelInconsistencyRun: h.releaseModelInconsistencyRun,
  },
  fabFileChunkRepository: {},
  fabFileRepository: {},
  userRepository: { findById: h.findUserById },
  spendFreezeRepository: { findActiveForSubject: h.findSpendFreeze },
}));

import { ForbiddenError } from '@bike4mind/utils';
import { AI_ACCESS_REVOKED_MESSAGE } from '@bike4mind/services/userService/accountState';
import { dispatch } from './lakeInconsistencyModelDetection';

const usageModel: ModelInfo = {
  id: 'test-model',
  name: 'Test model',
  type: 'text',
  backend: ModelBackend.OpenAI,
  contextWindow: 100_000,
  max_tokens: 4096,
  pricing: { 100000: { input: 1e-6, output: 2e-6, cache_read: 0.1e-6, cache_write: 1.25e-6 } },
};

const lake = { id: 'lakeDoc1', datalakeTag: 'datalake:acme', createdByUserId: 'owner1' };

const emptyResult = {
  findings: [],
  memberCount: 0,
  memberSampled: false,
  batchesRun: 0,
  batchesFailed: 0,
  batchesUnpersisted: 0,
  subjectsDropped: 0,
  dismissedSuppressed: 0,
  subjectsMerged: 0,
  deadlineReached: false,
  truncated: false,
};

const invoke = (body: Record<string, unknown> = { dataLakeId: 'lake1', userId: 'u1' }, remainingMs = 600_000) =>
  (dispatch as unknown as (event: unknown, context: unknown) => Promise<void>)(
    { Records: [{ body: JSON.stringify(body) }] },
    { getRemainingTimeInMillis: () => remainingMs }
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.getSettingsValue.mockResolvedValue(true);
  h.findById.mockResolvedValue(lake);
  h.claimModelInconsistencyRun.mockResolvedValue(true);
  h.releaseModelInconsistencyRun.mockResolvedValue(undefined);
  h.detectLakeInconsistenciesModel.mockResolvedValue(emptyResult);
  h.recordLakeFindings.mockResolvedValue({ recorded: 0, failed: 0 });
  h.getEffectiveLLMApiKeys.mockResolvedValue({});
  h.listGrantsByLake.mockResolvedValue([]);
  h.findUserById.mockImplementation(async (id: string) => ({ id }));
  h.createCompletionMeter.mockReturnValue(async () => {
    throw new Error('Automatic detection must not reserve credits');
  });
  h.createModelAdmission.mockResolvedValue({ assert: h.assertModel });
  h.assertModel.mockResolvedValue(undefined);
  h.findOrganization.mockResolvedValue({ id: 'org1' });
  h.recordUsage.mockResolvedValue(null);
  h.findSpendFreeze.mockResolvedValue(null);
  h.createUsageStore.mockReturnValue({
    findOrganizationById: h.findOrganization,
    usageEvents: { record: h.recordUsage },
  });
});

describe('lakeInconsistencyModelDetection queue handler (#3057)', () => {
  it('runs the detector for the queued lake', async () => {
    await invoke();

    expect(h.detectLakeInconsistenciesModel).toHaveBeenCalledTimes(1);
    expect(h.detectLakeInconsistenciesModel.mock.calls[0][0]).toBe(lake);
  });

  it('attributes model keys and usage to the effective owner after a transfer', async () => {
    // A transferred lake still carries its original createdByUserId. Charging that is charging the
    // person it was transferred away from - resolveEffectiveOwnerIds is the rule the rest of the lake
    // surface already uses to answer who pays, and `endUserId` must carry the same id to the provider.
    h.listGrantsByLake.mockResolvedValue([{ principalType: 'user', principalId: 'newOwner', role: 'owner' }]);

    await invoke();

    expect(h.getEffectiveLLMApiKeys).toHaveBeenCalledWith('newOwner', expect.anything(), expect.anything());
    expect(h.detectLakeInconsistenciesModel.mock.calls[0][1].endUserId).toBe('newOwner');
  });

  it('records model usage without reserving or debiting the effective owner', async () => {
    h.listGrantsByLake.mockResolvedValue([{ principalType: 'user', principalId: 'newOwner', role: 'owner' }]);
    h.findUserById.mockResolvedValue({ id: 'newOwner', credits: 0 });
    await invoke();
    expect(h.createCompletionMeter).not.toHaveBeenCalled();
    const meter: CompletionMeter = h.detectLakeInconsistenciesModel.mock.calls[0][1].meter;
    const completion = await meter(usageModel, [], 100, [usageModel]);
    expect(h.createModelAdmission).toHaveBeenCalledWith({ id: 'newOwner', credits: 0 }, [usageModel], true);
    expect(h.assertModel).toHaveBeenCalledExactlyOnceWith(usageModel.id);
    await expect(completion.settle({ inputTokens: 1000, outputTokens: 100 })).resolves.toBe(0);
    await completion.refund();
    expect(h.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'newOwner',
        ownerId: 'newOwner',
        ownerType: CreditHolderType.User,
        dataLakeId: lake.id,
        creditsCharged: 0,
        inputTokens: 1000,
        outputTokens: 100,
        costUsd: expect.any(Number),
      })
    );
    expect(h.recordUsage.mock.calls[0][0].costUsd).toBeGreaterThan(0);
    expect(h.createUsageStore).toHaveBeenCalledWith({ lookupTimeoutMS: 1000, writeTimeoutMS: 3000 });
  });

  it('attributes usage to the owners organization and preserves cache counters', async () => {
    h.findUserById.mockResolvedValue({ id: 'owner1', organizationId: 'org1', credits: 0 });
    await invoke();
    const meter: CompletionMeter = h.detectLakeInconsistenciesModel.mock.calls[0][1].meter;
    const completion = await meter(usageModel, [], 100, [usageModel]);
    await completion.settle({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 10,
    });
    expect(h.recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: 'org1',
        ownerType: CreditHolderType.Organization,
        creditsCharged: 0,
        cachedInputTokens: 50,
        cacheWriteTokens: 10,
      })
    );
  });

  it('does not invent usage or a charge when no tokens were reported', async () => {
    await invoke();
    const meter: CompletionMeter = h.detectLakeInconsistenciesModel.mock.calls[0][1].meter;
    const completion = await meter(usageModel, [], 100);
    await expect(completion.settle({})).resolves.toBe(0);
    expect(h.createUsageStore).not.toHaveBeenCalled();
    expect(h.recordUsage).not.toHaveBeenCalled();
  });

  it.each(['missing', 'lookup-failure', 'write-failure'])(
    'does not replay inference or book personally after usage %s',
    async failure => {
      h.findUserById.mockResolvedValue({ id: 'owner1', organizationId: 'org1' });
      if (failure === 'missing') h.findOrganization.mockResolvedValue(null);
      if (failure === 'lookup-failure') h.findOrganization.mockRejectedValue(new Error('lookup failed'));
      if (failure === 'write-failure') h.recordUsage.mockRejectedValue(new Error('write failed'));
      let providerCalls = 0;
      h.detectLakeInconsistenciesModel.mockImplementation(
        async (_lake: unknown, adapters: { meter: CompletionMeter }) => {
          const completion = await adapters.meter(usageModel, [], 100);
          await withMeteredCompletion(completion, { inputTokens: 100 }, async () => {
            providerCalls++;
          });
          return emptyResult;
        }
      );
      await expect(invoke()).resolves.toBeUndefined();
      expect(providerCalls).toBe(1);
      expect(h.detectLakeInconsistenciesModel).toHaveBeenCalledOnce();
      if (failure !== 'write-failure') expect(h.recordUsage).not.toHaveBeenCalled();
      expect(h.loggerWarn).toHaveBeenCalled();
    }
  );

  it('preserves the read-only owner and organization spend freeze without reserving credits', async () => {
    h.findUserById.mockResolvedValue({ id: 'owner1', organizationId: 'org1', credits: 0 });
    h.findSpendFreeze.mockResolvedValue({
      scopeType: CreditHolderType.Organization,
      frozenAt: new Date('2026-01-01T00:00:00Z'),
    });
    await invoke();
    const meter: CompletionMeter = h.detectLakeInconsistenciesModel.mock.calls[0][1].meter;
    await expect(meter(usageModel, [], 100)).rejects.toMatchObject({ additionalInfo: { errorCode: 'spend_frozen' } });
    expect(h.findSpendFreeze).toHaveBeenCalledExactlyOnceWith({
      userId: 'owner1',
      organizationId: 'org1',
      apiKeyId: null,
    });
    expect(h.createCompletionMeter).not.toHaveBeenCalled();
    expect(h.recordUsage).not.toHaveBeenCalled();
  });

  it('preserves AI and model admission before any usage callback is returned', async () => {
    const refusal = new ForbiddenError(AI_ACCESS_REVOKED_MESSAGE);
    h.assertModel.mockRejectedValue(refusal);
    await invoke();
    const meter: CompletionMeter = h.detectLakeInconsistenciesModel.mock.calls[0][1].meter;
    await expect(meter(usageModel, [], 100)).rejects.toBe(refusal);
    expect(h.recordUsage).not.toHaveBeenCalled();
    expect(h.createCompletionMeter).not.toHaveBeenCalled();
  });

  it('drops the run, releasing the lease, when the owner account is gone', async () => {
    h.findUserById.mockResolvedValue(null);

    await invoke();

    expect(h.detectLakeInconsistenciesModel).not.toHaveBeenCalled();
    expect(h.createCompletionMeter).not.toHaveBeenCalled();
    expect(h.getEffectiveLLMApiKeys).not.toHaveBeenCalled();
    expect(h.releaseModelInconsistencyRun).toHaveBeenCalledOnce();
  });

  it('preserves terminal downstream refusal handling without retries', async () => {
    h.detectLakeInconsistenciesModel.mockRejectedValue(
      Object.assign(new Error('no credits'), { additionalInfo: { errorCode: 'insufficient_credits' } })
    );

    await expect(invoke()).resolves.toBeUndefined();
    expect(h.releaseModelInconsistencyRun).toHaveBeenCalledOnce();
    expect(h.loggerWarn).toHaveBeenCalledWith(expect.stringContaining('lake owner refused'));
  });

  it('consumes the message when the owner may not use AI, instead of retrying into the DLQ', async () => {
    h.detectLakeInconsistenciesModel.mockRejectedValue(new ForbiddenError(AI_ACCESS_REVOKED_MESSAGE));

    await expect(invoke()).resolves.toBeUndefined();
    expect(h.releaseModelInconsistencyRun).toHaveBeenCalledOnce();
    expect(h.loggerWarn).toHaveBeenCalledWith(expect.stringContaining('lake owner refused'));
  });

  it('consumes the message when a reservation cannot be settled, instead of re-billing every batch on redelivery', async () => {
    const ledgerDown = new Error('ledger unavailable');
    h.detectLakeInconsistenciesModel.mockRejectedValue(new h.ContradictionSettlementError(ledgerDown));

    await expect(invoke()).resolves.toBeUndefined();
    expect(h.loggerError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('could not finalize'), {
      dataLakeId: lake.id,
      cause: ledgerDown,
    });
    expect(h.releaseModelInconsistencyRun).toHaveBeenCalledOnce();
  });

  it('still retries a 403 that is not an AI-access refusal', async () => {
    h.detectLakeInconsistenciesModel.mockRejectedValue(new ForbiddenError('some other forbidden'));

    await expect(invoke()).rejects.toThrow('some other forbidden');
    expect(h.releaseModelInconsistencyRun).toHaveBeenCalledOnce();
  });

  it('attributes usage to the creator when the lake carries no owner grant', async () => {
    await invoke();

    expect(h.getEffectiveLLMApiKeys).toHaveBeenCalledWith('owner1', expect.anything(), expect.anything());
    expect(h.detectLakeInconsistenciesModel.mock.calls[0][1].endUserId).toBe('owner1');
  });

  it('fails the run before any reservation when the grant read fails, rather than billing the creator', async () => {
    // A failed read says nothing about who owns the lake now; the creator may have transferred it away.
    h.listGrantsByLake.mockRejectedValue(new Error('mongo blip'));

    await expect(invoke()).rejects.toThrow('mongo blip');
    expect(h.findUserById).not.toHaveBeenCalled();
    expect(h.createCompletionMeter).not.toHaveBeenCalled();
    expect(h.getEffectiveLLMApiKeys).not.toHaveBeenCalled();
    expect(h.detectLakeInconsistenciesModel).not.toHaveBeenCalled();
    expect(h.releaseModelInconsistencyRun).toHaveBeenCalledOnce();
  });

  it('re-checks the kill-switch at consume time, not just at enqueue time', async () => {
    // A message can sit in the queue for the full visibility window and across retries, so a flag
    // flipped after the enqueue must still stop the spend.
    h.getSettingsValue.mockResolvedValue(false);

    await invoke();

    expect(h.detectLakeInconsistenciesModel).not.toHaveBeenCalled();
    expect(h.claimModelInconsistencyRun).not.toHaveBeenCalled();
  });

  it('lets a failed flag lookup throw so SQS retries, rather than dropping real work', async () => {
    // A rejected lookup is "we could not tell", not a resolved false - collapsing the two would
    // discard the run with no retry and no DLQ over a transient Mongo blip.
    h.getSettingsValue.mockRejectedValue(new Error('mongo unavailable'));

    await expect(invoke()).rejects.toThrow('mongo unavailable');
    expect(h.detectLakeInconsistenciesModel).not.toHaveBeenCalled();
  });

  it('drops the message when the lake no longer exists', async () => {
    h.findById.mockResolvedValue(null);

    await invoke();

    expect(h.detectLakeInconsistenciesModel).not.toHaveBeenCalled();
    expect(h.claimModelInconsistencyRun).not.toHaveBeenCalled();
  });

  it('does not run when another run already holds the lease', async () => {
    // The route's isLeaseHeld precondition cannot exclude a concurrent run - two requests can both
    // read "no lease" before either enqueues - so this guarded claim is the real mutual exclusion.
    h.claimModelInconsistencyRun.mockResolvedValue(false);

    await invoke();

    expect(h.detectLakeInconsistenciesModel).not.toHaveBeenCalled();
  });

  it('releases the lease it claimed, with the same stamp it claimed', async () => {
    await invoke();

    const claimedAt = h.claimModelInconsistencyRun.mock.calls[0][1];
    expect(h.releaseModelInconsistencyRun).toHaveBeenCalledWith(lake.id, claimedAt);
  });

  it('releases the lease even when the run throws, so a failure cannot wedge the lake', async () => {
    h.detectLakeInconsistenciesModel.mockRejectedValue(new Error('llm exploded'));

    await expect(invoke()).rejects.toThrow('llm exploded');
    expect(h.releaseModelInconsistencyRun).toHaveBeenCalledTimes(1);
  });

  it('resolves the LAKE OWNER api keys, not the enqueuing caller', async () => {
    await invoke({ dataLakeId: 'lake1', userId: 'someoneElse' });

    expect(h.getEffectiveLLMApiKeys.mock.calls[0][0]).toBe('owner1');
    expect(h.detectLakeInconsistenciesModel.mock.calls[0][1].endUserId).toBe('owner1');
  });

  it('persists each batch as it lands, under detector "model"', async () => {
    const findings = [{ kind: 'narrative-contradiction', subject: 'refund window', evidence: [], documentCount: 2 }];
    h.detectLakeInconsistenciesModel.mockImplementation(async (_lake, adapters) => {
      await adapters.onBatchFindings(findings);
      return { ...emptyResult, findings, batchesRun: 1 };
    });

    await invoke();

    expect(h.recordLakeFindings).toHaveBeenCalledTimes(1);
    const [lakeId, passed, options] = h.recordLakeFindings.mock.calls[0];
    expect(lakeId).toBe('lakeDoc1');
    expect(passed).toBe(findings);
    expect(options.detector).toBe('model');
  });

  it('stamps every batch of one run with the same seenAt rather than drifting by write latency', async () => {
    h.detectLakeInconsistenciesModel.mockImplementation(async (_lake, adapters) => {
      await adapters.onBatchFindings([
        { kind: 'narrative-contradiction', subject: 'a', evidence: [], documentCount: 2 },
      ]);
      await adapters.onBatchFindings([
        { kind: 'narrative-contradiction', subject: 'b', evidence: [], documentCount: 2 },
      ]);
      return { ...emptyResult, batchesRun: 2 };
    });

    await invoke();

    expect(h.recordLakeFindings).toHaveBeenCalledTimes(2);
    expect(h.recordLakeFindings.mock.calls[0][2].seenAt).toEqual(h.recordLakeFindings.mock.calls[1][2].seenAt);
  });

  it('passes the real Lambda clock so the run stops before it is killed mid-call', async () => {
    await invoke({ dataLakeId: 'lake1', userId: 'u1' }, 12_345);

    expect(h.detectLakeInconsistenciesModel.mock.calls[0][1].getRemainingTimeInMillis()).toBe(12_345);
  });

  it('degrades to no deadline when the context has no clock, rather than throwing mid-run', async () => {
    await (dispatch as unknown as (event: unknown, context: unknown) => Promise<void>)(
      { Records: [{ body: JSON.stringify({ dataLakeId: 'lake1', userId: 'u1' }) }] },
      {}
    );

    expect(h.detectLakeInconsistenciesModel.mock.calls[0][1].getRemainingTimeInMillis()).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('swallows a malformed payload rather than retrying something retry cannot fix', async () => {
    await (dispatch as unknown as (event: unknown, context: unknown) => Promise<void>)(
      { Records: [{ body: JSON.stringify({ userId: 'u1' }) }] },
      {}
    );

    expect(h.detectLakeInconsistenciesModel).not.toHaveBeenCalled();
    expect(h.loggerWarn).toHaveBeenCalled();
  });

  it('rethrows an infrastructure failure so SQS retries and then DLQs it', async () => {
    h.findById.mockRejectedValue(new Error('mongo timeout'));

    await expect(invoke()).rejects.toThrow('mongo timeout');
  });
});
