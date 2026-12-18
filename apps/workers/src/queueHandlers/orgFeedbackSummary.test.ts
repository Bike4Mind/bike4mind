import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChatModels, CreditHolderType, ModelBackend, type IUsageEventInput, type ModelInfo } from '@bike4mind/common';
import { LlmTimeoutError, SafetyRefusalError, type ICompletionBackend } from '@bike4mind/llm-adapters';
import type {
  OrgFeedbackSummaryAttemptRecord,
  OrgFeedbackSummaryOutcome,
} from '@bike4mind/database/models/social/OrgFeedbackSummaryAttemptModel';

const h = vi.hoisted(() => ({
  findOne: vi.fn(),
  getSettingsValue: vi.fn(),
  getEffectiveLLMApiKeys: vi.fn(),
  buildApiKeyTable: vi.fn((keys: Record<string, string>) => keys),
  getAvailableModels: vi.fn(),
  getLlmByModel: vi.fn(),
  updateOne: vi.fn(),
  orgFeedbackReport: vi.fn(),
  findMemberUserIds: vi.fn(),
  complete: vi.fn<ICompletionBackend['complete']>(),
  get: vi.fn(),
  register: vi.fn(),
  claimDispatch: vi.fn(),
  stageOutcome: vi.fn(),
  flushUsage: vi.fn(),
  markArtifactStored: vi.fn(),
  retire: vi.fn(),
  markFailed: vi.fn(),
  recordUsage: vi.fn<(event: IUsageEventInput) => Promise<void>>(),
  upload: vi.fn(),
  sendToClient: vi.fn(),
}));
vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => new Proxy({}, { get: () => 'mock' }) }) }));
vi.mock('@bike4mind/database', () => ({
  OrgFeedbackSummaryJob: { findOne: h.findOne, updateOne: h.updateOne },
  orgFeedbackReport: h.orgFeedbackReport,
  apiKeyRepository: {},
  adminSettingsRepository: { getSettingsValue: h.getSettingsValue },
}));
vi.mock('@bike4mind/database/models/social/OrgFeedbackSummaryAttemptModel', () => ({
  orgFeedbackSummaryAttemptStore: {
    get: h.get,
    register: h.register,
    claimDispatch: h.claimDispatch,
    stageOutcome: h.stageOutcome,
    flushUsage: h.flushUsage,
    markArtifactStored: h.markArtifactStored,
    retire: h.retire,
    markFailed: h.markFailed,
  },
  OrgFeedbackSummaryRecoveryError: class extends Error {},
}));
vi.mock('@bike4mind/database/infra', () => ({ organizationRepository: { findMemberUserIds: h.findMemberUserIds } }));
vi.mock('@bike4mind/utils', () => ({ getSettingsByNames: vi.fn() }));
vi.mock('@bike4mind/observability', () => ({ Logger: class {} }));
vi.mock('@bike4mind/services', async original => ({
  ...(await original<typeof import('@bike4mind/services')>()),
  apiKeyService: { getEffectiveLLMApiKeys: h.getEffectiveLLMApiKeys },
}));
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  buildApiKeyTable: h.buildApiKeyTable,
  getAvailableModels: h.getAvailableModels,
  getLlmByModel: h.getLlmByModel,
}));
vi.mock('@bike4mind/fab-pipeline', () => ({
  S3Storage: class {
    upload = h.upload;
  },
}));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: h.sendToClient }));
import { runOrgFeedbackSummary } from './orgFeedbackSummary';

const message = {
  jobType: 'orgFeedbackSummary' as const,
  summaryJobId: 'job-1',
  organizationId: 'org-1',
  userId: 'requester-1',
  startDate: '2026-08-01T00:00:00.000Z',
  endDate: '2026-08-31T23:59:59.999Z',
};
const job = {
  summaryJobId: message.summaryJobId,
  organizationId: message.organizationId,
  requestedBy: message.userId,
  status: 'pending',
};
const report = {
  range: { from: message.startDate, to: message.endDate },
  totals: { count: 7 },
  byDay: [{ day: '2026-08-02', count: 7 }],
  bySubject: [{ key: 'chat', count: 7 }],
  byType: [{ key: 'bug', count: 5 }],
  byStatus: [{ key: 'open', count: 6 }],
  byTag: [{ key: 'slow', count: 3 }],
  byTagTruncated: false,
  byMember: [{ userId: 'member-1', displayName: 'Casey Member', count: 7 }],
};
const model: ModelInfo = {
  id: ChatModels.CLAUDE_5_5_HAIKU_BEDROCK,
  name: 'Test model',
  type: 'text',
  backend: ModelBackend.Bedrock,
  contextWindow: 100_000,
  max_tokens: 4096,
  pricing: {
    100: { input: 1e-6, output: 2e-6, cache_read: 0.1e-6, cache_write: 1.25e-6 },
    100000: { input: 3e-6, output: 5e-6, cache_read: 0.3e-6, cache_write: 3.75e-6 },
  },
  priceSource: 'catalog',
  priceRowId: 'fixture-rate',
};
const usage = {
  inputTokens: 60,
  outputTokens: 10,
  cacheReadInputTokens: 35,
  cacheCreationInputTokens: 20,
  cacheWrite1hInputTokens: 5,
  stopReason: 'end_turn',
};
const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() });
const run = () => runOrgFeedbackSummary(message, logger() as never);
const frames = () => h.sendToClient.mock.calls.map(call => call[2] as { status: string });
let receipt: OrgFeedbackSummaryAttemptRecord | null;

beforeEach(() => {
  vi.resetAllMocks();
  receipt = null;
  h.findOne.mockImplementation(async () => ({ ...job }));
  h.updateOne.mockResolvedValue({ matchedCount: 1 });
  h.getSettingsValue.mockResolvedValue(undefined);
  h.getEffectiveLLMApiKeys.mockResolvedValue({ anthropic: 'fixture-key' });
  h.buildApiKeyTable.mockImplementation(keys => keys);
  h.getAvailableModels.mockResolvedValue([model]);
  h.getLlmByModel.mockReturnValue({ complete: h.complete });
  h.orgFeedbackReport.mockResolvedValue(report);
  h.findMemberUserIds.mockResolvedValue({ userIds: ['member-1'], aclOnly: [], stampOnly: [] });
  h.sendToClient.mockResolvedValue(undefined);
  h.upload.mockResolvedValue(undefined);
  h.recordUsage.mockResolvedValue(undefined);
  h.get.mockImplementation(async () => receipt && structuredClone(receipt));
  h.register.mockImplementation(async input => {
    receipt = {
      _id: 'receipt-1',
      ...input,
      requestId: '0e588af0-2072-466c-a073-e74a1119e40b',
      usageEventId: '507f1f77bcf86cd799439011',
      state: 'registered',
      accounting: 'pending',
      artifactStored: false,
      revision: 0,
      createdAt: new Date(),
    };
    return structuredClone(receipt);
  });
  h.claimDispatch.mockImplementation(async () => {
    if (receipt?.state !== 'registered') return null;
    receipt.state = 'dispatched';
    receipt.dispatchToken = 'dispatch-1';
    receipt.dispatchedAt = new Date();
    return receipt.dispatchToken;
  });
  h.stageOutcome.mockImplementation(async (_attempt, _token, outcome: OrgFeedbackSummaryOutcome) => {
    receipt!.state = 'outcome_known';
    receipt!.outcome = structuredClone(outcome);
    receipt!.accounting = outcome.usage ? 'pending' : 'unresolved';
  });
  h.flushUsage.mockImplementation(async () => {
    if (receipt!.accounting === 'pending') {
      await h.recordUsage({
        ...receipt!.outcome!.usage!,
        requestId: receipt!.requestId!,
        userId: message.userId,
        ownerId: message.organizationId,
        ownerType: CreditHolderType.Organization,
      });
      receipt!.accounting = 'recorded';
    }
    return structuredClone(receipt);
  });
  h.markArtifactStored.mockImplementation(async () => {
    receipt!.artifactStored = true;
  });
  h.retire.mockImplementation(async () => {
    receipt!.state = 'completed';
  });
  h.markFailed.mockResolvedValue(true);
  h.complete.mockImplementation(async (_model, _messages, _options, onText) => {
    await onText(['Feedback was steady.'], usage);
  });
});
afterEach(() => vi.useRealTimers());

it('uses single-attempt transport and the selected model', async () => {
  h.getSettingsValue.mockResolvedValue('selected-model');
  h.getAvailableModels.mockResolvedValue([{ ...model, id: 'selected-model', backend: ModelBackend.Anthropic }]);
  await run();
  expect(h.complete.mock.calls[0]).toMatchObject([
    'selected-model',
    expect.any(Array),
    { stream: false, retryMode: 'single-attempt', maxTokens: 2000 },
    expect.any(Function),
  ]);
  expect(JSON.parse(h.upload.mock.calls[0][0]).model).toBe('selected-model');
});
it('sends counts without member text or identifiers and retains truncation metadata', async () => {
  h.orgFeedbackReport.mockResolvedValue({
    ...report,
    byTag: Array.from({ length: 50 }, (_, i) => ({ key: `tag-${i}`, count: 1 })),
    byTagTruncated: true,
  });
  await run();
  const prompt = JSON.stringify(h.complete.mock.calls[0][1]);
  expect(prompt).toContain('Total items: 7');
  expect(prompt).toContain('more tags exist');
  expect(prompt).not.toMatch(/Casey Member|member-1|tag-20/);
  expect(JSON.parse(h.upload.mock.calls[0][0]).counts.byTagTruncated).toBe(true);
});
it.each([0, 20, 21])('correctly labels a %s-row tag list', async count => {
  h.orgFeedbackReport.mockResolvedValue({
    ...report,
    byTag: Array.from({ length: count }, (_, i) => ({ key: `tag-${i}`, count: 1 })),
  });
  await run();
  expect(JSON.stringify(h.complete.mock.calls[0][1]).includes('more tags exist')).toBe(count > 20);
});
it('prices native cache and prompt usage with frozen model rates and zero credits', async () => {
  await run();
  expect(h.recordUsage).toHaveBeenCalledOnce();
  const row = h.recordUsage.mock.calls[0][0];
  expect(row).toMatchObject({
    userId: message.userId,
    ownerId: message.organizationId,
    ownerType: CreditHolderType.Organization,
    inputTokens: 60,
    outputTokens: 10,
    cachedInputTokens: 35,
    cacheWriteTokens: 20,
    cacheWrite1hTokens: 5,
    creditsCharged: 0,
    feature: 'operations',
    source: 'system',
    provider: 'bedrock',
    model: model.id,
    priceSource: 'catalog',
    priceRowId: 'fixture-rate',
    rates: { tierKey: 100000 },
    settledBasis: 'provider',
  });
  expect(row.costUsd).toBeCloseTo(326.75 / 1_000_000, 12);
  expect(JSON.stringify(row)).not.toMatch(/Feedback was steady|job-1|2026-08|Casey/);
});
it('prices individual reported turns without double-counting aggregate usage', async () => {
  h.complete.mockImplementationOnce(async (_m, _msgs, _opts, callback) => {
    await callback(['Feedback was steady.'], {
      ...usage,
      turnUsage: [
        { inputTokens: 50, outputTokens: 20, cacheReadInputTokens: 10, cacheCreationInputTokens: 10 },
        {
          inputTokens: 90,
          outputTokens: 15,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 15,
          cacheWrite1hInputTokens: 4,
        },
      ],
    });
  });
  await run();
  expect(h.recordUsage.mock.calls[0][0]).toMatchObject({
    inputTokens: 140,
    outputTokens: 35,
    cachedInputTokens: 30,
    cacheWriteTokens: 25,
    turnUsage: [{ tierKey: 100 }, { tierKey: 100000 }],
  });
});
it('keeps zero-price cache usage instead of inventing a customer debit', async () => {
  h.getAvailableModels.mockResolvedValue([{ ...model, pricing: {}, freeToRun: true }]);
  h.complete.mockImplementationOnce(async (_m, _msgs, _opts, callback) =>
    callback(['Summary'], { cacheReadInputTokens: 18 })
  );
  await run();
  expect(h.recordUsage).toHaveBeenCalledWith(
    expect.objectContaining({ costUsd: 0, cachedInputTokens: 18, creditsCharged: 0 })
  );
});
it.each(['unavailable', 'unsupported', 'uninitialized'] as const)(
  'fails before dispatch for an %s model',
  async scenario => {
    if (scenario === 'unavailable') h.getAvailableModels.mockResolvedValue([]);
    if (scenario === 'unsupported')
      h.getAvailableModels.mockResolvedValue([{ ...model, backend: ModelBackend.Gemini }]);
    if (scenario === 'uninitialized') h.getLlmByModel.mockReturnValue(null);
    await expect(run()).rejects.toThrow();
    expect(h.claimDispatch).not.toHaveBeenCalled();
    expect(h.complete).not.toHaveBeenCalled();
  }
);
it.each(['lookup rejection', 'missing user', 'missing organization', 'purge marker', 'transaction unavailable'])(
  'does not spend when preflight fails: %s',
  async reason => {
    h.register.mockRejectedValueOnce(new Error(reason));
    await expect(run()).rejects.toThrow(reason);
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.upload).not.toHaveBeenCalled();
  }
);
it.each(['requestedBy', 'organizationId'] as const)('rejects a persisted %s mismatch before spending', async field => {
  h.findOne.mockResolvedValue({ ...job, [field]: 'other' });
  await expect(run()).rejects.toThrow('owner does not match');
  expect(h.complete).not.toHaveBeenCalled();
});
it.each(['processing', 'failed'])('does not infer again for a legacy %s job without a receipt', async status => {
  h.findOne.mockResolvedValue({ ...job, status });
  await expect(run()).rejects.toThrow('Legacy summary dispatch is unresolved');
  expect(h.register).not.toHaveBeenCalled();
  expect(h.complete).not.toHaveBeenCalled();
});
it('preserves the completed legacy fast path and drops expired jobs', async () => {
  h.findOne.mockResolvedValueOnce({ ...job, status: 'completed' }).mockResolvedValueOnce(null);
  await run();
  await run();
  expect(h.complete).not.toHaveBeenCalled();
  expect(h.register).not.toHaveBeenCalled();
  expect(frames()).toHaveLength(1);
});
it('replays a rejected ledger insert from the durable receipt without another provider call', async () => {
  h.recordUsage.mockRejectedValueOnce(new Error('ledger unavailable'));
  await expect(run()).rejects.toThrow('ledger unavailable');
  expect(receipt).toMatchObject({ state: 'outcome_known', accounting: 'pending' });
  expect(h.upload).not.toHaveBeenCalled();
  h.findOne.mockResolvedValue({ ...job, status: 'failed' });
  await run();
  expect(h.complete).toHaveBeenCalledOnce();
  expect(h.recordUsage).toHaveBeenCalledTimes(2);
  expect(h.upload).toHaveBeenCalledOnce();
});
it.each(['upload', 'artifact acknowledgement', 'completion acknowledgement'] as const)(
  'recovers %s failure without repeating paid inference',
  async failure => {
    if (failure === 'upload') h.upload.mockRejectedValueOnce(new Error('storage unavailable'));
    if (failure === 'artifact acknowledgement')
      h.markArtifactStored.mockRejectedValueOnce(new Error('storage acknowledgement lost'));
    if (failure === 'completion acknowledgement')
      h.updateOne.mockImplementation(async (_query, update) => {
        if (update.status === 'completed') {
          h.findOne.mockResolvedValue({ ...job, status: 'completed' });
          throw new Error('completion acknowledgement lost');
        }
        return { matchedCount: 0 };
      });
    await expect(run()).rejects.toThrow();
    if (failure !== 'completion acknowledgement') h.findOne.mockResolvedValue({ ...job, status: 'failed' });
    await run();
    expect(h.complete).toHaveBeenCalledOnce();
    expect(h.recordUsage).toHaveBeenCalledOnce();
  }
);
it('repairs accounting even when the presentation job is completed or expired', async () => {
  h.recordUsage.mockRejectedValueOnce(new Error('ledger unavailable'));
  await expect(run()).rejects.toThrow();
  h.findOne.mockResolvedValueOnce({ ...job, status: 'completed' });
  await run();
  expect(h.recordUsage).toHaveBeenCalledTimes(2);
  expect(h.complete).toHaveBeenCalledOnce();
});
it('does not rerun an uncertain dispatch after receipt persistence fails', async () => {
  h.stageOutcome.mockRejectedValueOnce(new Error('receipt unavailable'));
  await expect(run()).rejects.toThrow('receipt unavailable');
  receipt!.dispatchedAt = new Date(Date.now() - 180_000);
  h.findOne.mockResolvedValue({ ...job, status: 'failed' });
  await expect(run()).rejects.toThrow('Provider outcome is unresolved');
  expect(h.complete).toHaveBeenCalledOnce();
});
it('does not release or fail the winner when a concurrent delivery sees an active dispatch', async () => {
  const provider = Promise.withResolvers<void>();
  h.complete.mockImplementationOnce(async (_m, _msgs, _opts, callback) => {
    await provider.promise;
    await callback(['Summary'], usage);
  });
  const winner = run();
  await vi.waitFor(() => expect(h.complete).toHaveBeenCalledOnce());
  const mutations = h.updateOne.mock.calls.length;
  await run();
  expect(h.updateOne).toHaveBeenCalledTimes(mutations);
  expect(frames().some(frame => frame.status === 'failed')).toBe(false);
  provider.resolve();
  await winner;
  expect(h.complete).toHaveBeenCalledOnce();
  expect(h.recordUsage).toHaveBeenCalledOnce();
});
it('does not release the window when it loses the dispatch claim', async () => {
  h.claimDispatch.mockResolvedValueOnce(null);
  await run();
  expect(h.complete).not.toHaveBeenCalled();
  expect(h.updateOne.mock.calls.some(call => call[1].status === 'failed')).toBe(false);
});
it('waits for timeout settlement and late usage recording before preserving the original timeout', async () => {
  vi.useFakeTimers();
  const provider = Promise.withResolvers<void>();
  const insert = Promise.withResolvers<void>();
  h.recordUsage.mockReturnValueOnce(insert.promise);
  h.complete.mockImplementationOnce(async (_m, _msgs, _opts, callback) => {
    await provider.promise;
    await callback(['Do not upload'], usage);
  });
  const outcome = vi.fn();
  const pending = run().catch(outcome);
  await vi.advanceTimersByTimeAsync(60_000);
  const options = h.complete.mock.calls[0][2];
  expect(options.abortSignal?.aborted).toBe(true);
  expect(outcome).not.toHaveBeenCalled();
  provider.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.recordUsage).toHaveBeenCalledWith(
    expect.objectContaining({
      inputTokens: 0,
      outputTokens: 0,
      providerInputTokens: 60,
      providerOutputTokens: 10,
      status: 'timeout',
    })
  );
  expect(outcome).not.toHaveBeenCalled();
  insert.resolve();
  await pending;
  expect(outcome).toHaveBeenCalledWith(options.abortSignal?.reason);
  expect(h.upload).not.toHaveBeenCalled();
});
it('disarms the deadline before awaiting recording', async () => {
  vi.useFakeTimers();
  const insert = Promise.withResolvers<void>();
  h.recordUsage.mockReturnValueOnce(insert.promise);
  const pending = run();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.complete.mock.calls[0][2].abortSignal?.aborted).toBe(false);
  insert.resolve();
  await pending;
});
it.each(['ordinary', 'refusal', 'timeout'] as const)(
  'records reported usage and preserves the original %s failure',
  async kind => {
    const error =
      kind === 'refusal'
        ? new SafetyRefusalError(model.id, usage)
        : kind === 'timeout'
          ? new LlmTimeoutError('request', 1000, 'provider timeout', { usage })
          : new Error('provider failed');
    h.complete.mockImplementationOnce(async (_m, _msgs, _opts, callback) => {
      if (kind === 'ordinary') await callback([], usage);
      throw error;
    });
    h.recordUsage.mockRejectedValueOnce(new Error('ledger unavailable'));
    await expect(run()).rejects.toBe(error);
    expect(h.recordUsage).toHaveBeenCalledOnce();
    expect(h.upload).not.toHaveBeenCalled();
    h.findOne.mockResolvedValue({ ...job, status: 'failed' });
    await expect(run()).rejects.toThrow(error.message);
    expect(h.complete).toHaveBeenCalledOnce();
    expect(receipt!.accounting).toBe('recorded');
  }
);
it.each(['missing', 'all-zero'] as const)('does not fabricate %s usage and keeps accounting unresolved', async mode => {
  h.complete.mockImplementationOnce(async (_m, _msgs, _opts, callback) =>
    callback(['Summary'], mode === 'missing' ? undefined : { inputTokens: 0, outputTokens: 0 })
  );
  await run();
  expect(h.recordUsage).not.toHaveBeenCalled();
  expect(receipt!.accounting).toBe('unresolved');
  expect(h.upload).toHaveBeenCalledOnce();
});
it('records an empty response before reporting the provider outcome error', async () => {
  h.complete.mockImplementationOnce(async (_m, _msgs, _opts, callback) => callback([], usage));
  await expect(run()).rejects.toThrow('Empty summary response');
  expect(h.recordUsage).toHaveBeenCalledOnce();
  expect(h.upload).not.toHaveBeenCalled();
});
it('preserves the original failure when the failed-status and progress writes also reject', async () => {
  const error = new Error('provider unavailable');
  h.complete.mockRejectedValueOnce(error);
  h.updateOne.mockImplementation(async (_q, update) => {
    if (update.status === 'failed') throw new Error('status unavailable');
    return {};
  });
  h.sendToClient.mockImplementation(async (_u, _e, payload) => {
    if (payload.status === 'failed') throw new Error('socket unavailable');
  });
  await expect(run()).rejects.toBe(error);
});
it('isolates the completion websocket failure after durable completion', async () => {
  h.sendToClient.mockImplementation(async (_u, _e, payload) => {
    if (payload.status === 'completed') throw new Error('socket unavailable');
  });
  await run();
  expect(h.retire).toHaveBeenCalledOnce();
  expect(h.updateOne.mock.calls.some(call => call[1].status === 'failed')).toBe(false);
});
it('falls back to the default model when the selected backend lacks single-attempt recovery', async () => {
  h.getSettingsValue.mockResolvedValue('gemini-model');
  h.getAvailableModels.mockResolvedValue([{ ...model, id: 'gemini-model', backend: ModelBackend.Gemini }, model]);
  await run();
  expect(h.complete).toHaveBeenCalledOnce();
  expect(h.complete.mock.calls[0][0]).toBe(model.id);
  expect(h.claimDispatch.mock.calls[0][1]).toMatchObject({ id: model.id, backend: ModelBackend.Bedrock });
  expect(JSON.parse(h.upload.mock.calls[0][0] as string)).toMatchObject({ model: model.id });
});
it('acknowledges a redelivery of a durably failed job instead of sending it to the DLQ', async () => {
  h.complete.mockRejectedValueOnce(new Error('provider failed'));
  await expect(run()).rejects.toThrow('provider failed');
  receipt!.state = 'completed';
  h.findOne.mockResolvedValue({ ...job, status: 'failed' });
  h.markFailed.mockClear();
  await run();
  expect(h.complete).toHaveBeenCalledOnce();
  expect(h.markFailed).not.toHaveBeenCalled();
});
it('checks the reserve before claiming dispatch', async () => {
  await expect(
    runOrgFeedbackSummary(message, logger() as never, minimum => {
      if (minimum) throw new Error('reserve unavailable');
    })
  ).rejects.toThrow('reserve unavailable');
  expect(h.claimDispatch).not.toHaveBeenCalled();
  expect(h.complete).not.toHaveBeenCalled();
});
