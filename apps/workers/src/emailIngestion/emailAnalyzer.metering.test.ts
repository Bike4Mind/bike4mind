import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatModels, ModelBackend, type ModelInfo } from '@bike4mind/common';
import type { ICompletionBackend } from '@bike4mind/llm-adapters';
import { meterEmailBackend as emailStageBackend } from './emailAnalyzer';
const h = vi.hoisted(() => ({
  get: vi.fn(),
  getResult: vi.fn(),
  register: vi.fn(),
  claimDispatch: vi.fn(),
  releaseUnsentClaim: vi.fn(),
  stageOutcome: vi.fn(),
  flushUsage: vi.fn(),
  provider: vi.fn(),
  resolveBackend: vi.fn(),
  remaining: vi.fn(),
}));
vi.mock('@bike4mind/database', async original => ({
  ...(await original<typeof import('@bike4mind/database')>()),
  emailAnalysisAttemptStore: h,
}));
const model: ModelInfo = {
  id: ChatModels.CLAUDE_4_5_HAIKU_BEDROCK,
  name: 'Fixture',
  type: 'text',
  backend: ModelBackend.Bedrock,
  contextWindow: 100000,
  max_tokens: 4096,
  pricing: {
    100: { input: 1e-6, output: 2e-6, cache_read: 0.1e-6, cache_write: 1.25e-6 },
    100000: { input: 3e-6, output: 5e-6, cache_read: 0.3e-6, cache_write: 3.75e-6 },
  },
  priceSource: 'catalog',
  priceRowId: 'test-price-row',
};
const owner = {
  emailId: '1234567890abcdef12345678',
  userId: '234567890abcdef123456789',
  organizationId: '34567890abcdef1234567890',
};
const record = {
  _id: 'attempt',
  ...owner,
  stage: 'analysis',
  state: 'registered',
  accounting: 'pending',
  projected: false,
  revision: 0,
  createdAt: new Date(),
};
const usage = {
  inputTokens: 60,
  outputTokens: 10,
  cacheReadInputTokens: 35,
  cacheCreationInputTokens: 20,
  cacheWrite1hInputTokens: 5,
  stopReason: 'end_turn',
};
const callback = vi.fn();
const run = (stage: 'analysis' | 'triage' = 'analysis', abortSignal?: AbortSignal) =>
  emailStageBackend(stage, owner, {
    resolveBackend: h.resolveBackend,
    remainingTime: h.remaining,
    canDispatch: async () => true,
  }).complete(
    model.id,
    [{ role: 'user', content: 'Fixture input' }],
    { maxTokens: 2000, stream: false, abortSignal },
    callback
  );
beforeEach(() => {
  vi.resetAllMocks();
  h.get.mockResolvedValue(null);
  h.register.mockResolvedValue(record);
  h.claimDispatch.mockResolvedValue('owned');
  h.remaining.mockReturnValue(120000);
  h.resolveBackend.mockResolvedValue({
    backend: { complete: h.provider } as ICompletionBackend,
    modelInfo: structuredClone(model),
  });
  h.provider.mockImplementation(async (_model, _messages, _options, onStream) => {
    await onStream(['Fixture reply'], usage);
  });
});
afterEach(() => vi.useRealTimers());
it.each(['analysis', 'triage'] as const)(
  'forces one supported provider attempt and freezes the %s usage facts',
  async stage => {
    await run(stage);
    expect(h.provider).toHaveBeenCalledOnce();
    expect(h.provider.mock.calls[0][2]).toMatchObject({
      retryMode: 'single-attempt',
      abortSignal: expect.any(AbortSignal),
    });
    expect(h.register).toHaveBeenCalledWith({ ...owner, stage });
    const fact = h.stageOutcome.mock.calls[0][2].usage;
    expect(fact).toMatchObject({
      source: 'system',
      feature: 'operations',
      provider: model.backend,
      model: model.id,
      creditsCharged: 0,
      inputTokens: 60,
      outputTokens: 10,
      cachedInputTokens: 35,
      cacheWriteTokens: 20,
      cacheWrite1hTokens: 5,
      priceRowId: 'test-price-row',
      rates: { tierKey: 100000 },
      status: 'ok',
    });
    expect(fact.costUsd).toBeCloseTo(326.75 / 1e6, 12);
    expect(JSON.stringify(fact)).not.toMatch(/Fixture input|Fixture reply|1234567890abcdef/);
  }
);
it('uses per-turn native cache buckets instead of pricing aggregate tokens twice', async () => {
  const turns = [
    { inputTokens: 50, outputTokens: 20, cacheReadInputTokens: 10, cacheCreationInputTokens: 10 },
    {
      inputTokens: 90,
      outputTokens: 15,
      cacheReadInputTokens: 20,
      cacheCreationInputTokens: 15,
      cacheWrite1hInputTokens: 4,
    },
  ];
  h.provider.mockImplementation(async (_m, _messages, _options, onStream) => {
    await onStream(['Reply'], usage);
    await onStream([], { turnUsage: turns, stopReason: 'end_turn' });
  });
  await run();
  expect(h.stageOutcome.mock.calls[0][2].usage).toMatchObject({
    inputTokens: 140,
    outputTokens: 35,
    cachedInputTokens: 30,
    cacheWriteTokens: 25,
    cacheWrite1hTokens: 4,
    turnUsage: [{ tierKey: 100 }, { tierKey: 100000 }],
  });
  expect(h.stageOutcome.mock.calls[0][2].usage.costUsd).toBeCloseTo(519.75 / 1e6, 12);
});
it('keeps sparse final callbacks from clearing previously reported usage', async () => {
  h.provider.mockImplementation(async (_m, _messages, _options, onStream) => {
    await onStream(['Reply'], usage);
    await onStream([], { stopReason: 'end_turn' });
  });
  await run();
  expect(h.stageOutcome.mock.calls[0][2].usage).toMatchObject({ inputTokens: 60, outputTokens: 10 });
});
it('latches native usage before a downstream callback throws', async () => {
  const failure = new Error('callback failed');
  callback.mockRejectedValueOnce(failure);
  await expect(run()).rejects.toBe(failure);
  expect(h.stageOutcome.mock.calls[0][2].usage).toMatchObject({ inputTokens: 60, outputTokens: 10, status: 'error' });
  expect(h.flushUsage).toHaveBeenCalledOnce();
});
it('retains usage and the original provider failure after successful recording', async () => {
  const failure = new Error('provider failed');
  h.provider.mockImplementation(async (_m, _messages, _options, onStream) => {
    await onStream([], usage);
    throw failure;
  });
  await expect(run()).rejects.toBe(failure);
  expect(h.stageOutcome.mock.calls[0][2]).toMatchObject({
    usage: { status: 'error', creditsCharged: 0 },
    result: { failure: { message: 'provider failed' } },
  });
  expect(h.flushUsage).toHaveBeenCalledOnce();
});
const bedrockThrottle = Object.assign(new Error('Provider throttled'), {
  name: 'ThrottlingException',
  $metadata: { httpStatusCode: 429 },
});

it.each([
  { backend: ModelBackend.Bedrock, failure: bedrockThrottle },
  {
    backend: ModelBackend.Bedrock,
    failure: Object.assign(new Error('Model is not ready'), {
      name: 'ModelNotReadyException',
      $metadata: { httpStatusCode: 429 },
    }),
  },
  {
    backend: ModelBackend.Anthropic,
    failure: Object.assign(new Error('Provider throttled'), { status: 429, type: 'rate_limit_error' }),
  },
  {
    backend: ModelBackend.OpenAI,
    failure: Object.assign(new Error('Provider throttled'), { status: 429, code: 'rate_limit_exceeded' }),
  },
])('releases a confirmed $backend rejection and surfaces the exact provider error', async ({ backend, failure }) => {
  h.resolveBackend.mockResolvedValue({ backend: { complete: h.provider }, modelInfo: { ...model, backend } });
  h.provider.mockRejectedValueOnce(failure);

  await expect(run()).rejects.toBe(failure);

  expect(h.releaseUnsentClaim).toHaveBeenCalledExactlyOnceWith(record, 'owned');
  expect(h.stageOutcome).not.toHaveBeenCalled();
  expect(h.flushUsage).not.toHaveBeenCalled();
});

it.each([
  {
    name: 'a modeled Bedrock 503',
    backend: ModelBackend.Bedrock,
    failure: Object.assign(new Error('Provider failed'), {
      name: 'ServiceUnavailableException',
      $metadata: { httpStatusCode: 503 },
    }),
  },
  {
    name: 'a modeled Anthropic 529',
    backend: ModelBackend.Anthropic,
    failure: Object.assign(new Error('Provider overloaded'), { status: 529, type: 'overloaded_error' }),
  },
  {
    name: 'a connection reset',
    backend: ModelBackend.Bedrock,
    failure: Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }),
  },
  {
    name: 'an untyped 429',
    backend: ModelBackend.Bedrock,
    failure: Object.assign(new Error('Provider rejected'), { status: 429 }),
  },
])('keeps $name on the durable failure path', async ({ backend, failure }) => {
  h.resolveBackend.mockResolvedValue({ backend: { complete: h.provider }, modelInfo: { ...model, backend } });
  h.provider.mockRejectedValueOnce(failure);

  await expect(run()).rejects.toBe(failure);

  expect(h.releaseUnsentClaim).not.toHaveBeenCalled();
  expect(h.stageOutcome.mock.calls[0][2].result.failure).toBeDefined();
  expect(h.flushUsage).toHaveBeenCalledOnce();
});

it('does not release a claim when a throttle follows a callback without tokens or output', async () => {
  h.provider.mockImplementationOnce(async (_model, _messages, _options, onStream) => {
    await onStream([], {});
    throw bedrockThrottle;
  });

  await expect(run()).rejects.toBe(bedrockThrottle);

  expect(h.releaseUnsentClaim).not.toHaveBeenCalled();
  expect(h.stageOutcome).toHaveBeenCalledOnce();
});

it('does not release a claim when the caller aborts and the provider reports a throttle', async () => {
  const controller = new AbortController();
  h.provider.mockImplementationOnce(async () => {
    controller.abort();
    throw bedrockThrottle;
  });

  await expect(run('analysis', controller.signal)).rejects.toBe(bedrockThrottle);

  expect(h.releaseUnsentClaim).not.toHaveBeenCalled();
  expect(h.stageOutcome).toHaveBeenCalledOnce();
});

it('keeps a recording failure visible for recovery rather than acknowledging it', async () => {
  const failure = new Error('recording failed');
  h.flushUsage.mockRejectedValueOnce(failure);
  await expect(run()).rejects.toBe(failure);
  expect(h.provider).toHaveBeenCalledOnce();
});
it('does not manufacture usage for a completion with no reported tokens', async () => {
  h.provider.mockImplementation(async (_m, _messages, _options, onStream) => {
    await onStream(['Reply'], { stopReason: 'end_turn' });
  });
  await run();
  expect(h.stageOutcome.mock.calls[0][2].usage).toBeUndefined();
});
it('recovers a saved result without consulting keys, models or a provider', async () => {
  h.get.mockResolvedValue({ ...record, state: 'outcome_known' });
  h.getResult.mockResolvedValue({ reply: 'Saved reply', info: { inputTokens: 20, outputTokens: 4 } });
  await run();
  expect(h.provider).not.toHaveBeenCalled();
  expect(h.resolveBackend).not.toHaveBeenCalled();
  expect(callback).toHaveBeenCalledWith(['Saved reply'], { inputTokens: 20, outputTokens: 4 });
});
it.each(['dispatched', 'completed', 'erased'] as const)('never infers again for an existing %s stage', async state => {
  h.get.mockResolvedValue({ ...record, state });
  await expect(run()).rejects.toThrow();
  expect(h.provider).not.toHaveBeenCalled();
  expect(h.claimDispatch).not.toHaveBeenCalled();
});
it('does not re-infer when a retained result expired', async () => {
  h.get.mockResolvedValue({ ...record, state: 'outcome_known' });
  h.getResult.mockResolvedValue(null);
  await expect(run()).rejects.toThrow('expired');
  expect(h.provider).not.toHaveBeenCalled();
});
it('does not claim a stage when invocation time is insufficient before setup', async () => {
  h.remaining.mockReturnValue(60000);
  await expect(run()).rejects.toThrow('deferred');
  expect(h.claimDispatch).not.toHaveBeenCalled();
  expect(h.provider).not.toHaveBeenCalled();
});
it('does not claim a stage if model setup consumed the dispatch budget', async () => {
  h.remaining.mockReturnValueOnce(75000).mockReturnValue(50000);
  await expect(run()).rejects.toThrow('after model setup');
  expect(h.claimDispatch).not.toHaveBeenCalled();
  expect(h.provider).not.toHaveBeenCalled();
});
it('releases only its known unsent claim if the claim operation consumed the remaining budget', async () => {
  h.remaining.mockReturnValueOnce(120000).mockReturnValueOnce(120000).mockReturnValue(50000);
  await expect(run()).rejects.toThrow('before provider dispatch');
  expect(h.releaseUnsentClaim).toHaveBeenCalledWith(record, 'owned');
  expect(h.provider).not.toHaveBeenCalled();
});
it('rejects unsupported backend retry semantics before dispatch', async () => {
  h.resolveBackend.mockResolvedValue({
    backend: { complete: h.provider },
    modelInfo: { ...model, backend: 'unsupported' },
  });
  await expect(run()).rejects.toThrow('single-attempt');
  expect(h.claimDispatch).not.toHaveBeenCalled();
  expect(h.provider).not.toHaveBeenCalled();
});
it('prices using an immutable snapshot even if the catalog object mutates in flight', async () => {
  const mutable = structuredClone(model);
  h.resolveBackend.mockResolvedValue({ backend: { complete: h.provider }, modelInfo: mutable });
  h.provider.mockImplementation(async (_m, _messages, _options, onStream) => {
    mutable.pricing = { 0: { input: 500, output: 500 } };
    await onStream(['Reply'], usage);
  });
  await run();
  expect(h.stageOutcome.mock.calls[0][2].usage.costUsd).toBeCloseTo(326.75 / 1e6, 12);
});
it('joins timeout cancellation and persists late reported usage before surfacing timeout', async () => {
  vi.useFakeTimers();
  h.provider.mockImplementation(async (_m, _messages, options, onStream) => {
    await new Promise<void>(resolve => options.abortSignal.addEventListener('abort', () => resolve(), { once: true }));
    await onStream([], usage);
    throw options.abortSignal.reason;
  });
  const pending = Promise.resolve(run());
  const assertion = expect(pending).rejects.toThrow('timed out');
  await vi.waitFor(() => expect(h.provider).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(25000);
  await assertion;
  expect(h.stageOutcome.mock.calls[0][2].usage).toMatchObject({
    inputTokens: 0,
    outputTokens: 0,
    status: 'timeout',
    providerInputTokens: 60,
  });
  expect(h.flushUsage).toHaveBeenCalledOnce();
});

it('keeps reasoning text out of both live and recovered analysis results', async () => {
  h.provider.mockImplementation(async (_m, _messages, _options, onStream) => {
    await onStream(['Private reasoning'], { channel: 'reasoning', inputTokens: 60 });
    await onStream(['Reply'], usage);
  });
  await run();
  expect(callback.mock.calls.map(([chunks]) => chunks.join('')).join('')).toBe('Reply');
  expect(h.stageOutcome.mock.calls[0][2].result.reply).toBe('Reply');
});
