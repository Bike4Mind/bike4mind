import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelBackend } from '@bike4mind/common';
import { PlatformCompletionMeter } from '../billing/platformCompletionMeter';
import { insightsHarness } from './activityInsights.test-fixtures';
import { activityInsightsUsage, completeActivityInsights } from './activityInsightsCompletion';

const h = vi.hoisted(() => ({
  openai: vi.fn(),
  anthropic: vi.fn(),
  bedrock: vi.fn(),
  gemini: vi.fn(),
  openaiConfig: vi.fn(),
  anthropicConfig: vi.fn(),
  bedrockConfig: vi.fn(),
  geminiConfig: vi.fn(),
}));
vi.mock('openai', () => ({
  default: class {
    constructor(config: unknown) {
      h.openaiConfig(config);
    }
    chat = { completions: { create: h.openai } };
  },
}));
vi.mock('@anthropic-ai/sdk', () => ({
  Anthropic: class {
    constructor(config: unknown) {
      h.anthropicConfig(config);
    }
    messages = { create: h.anthropic };
  },
}));
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: class {
    constructor(config: unknown) {
      h.bedrockConfig(config);
    }
    send = h.bedrock;
  },
  InvokeModelCommand: class {
    constructor(readonly input: unknown) {}
  },
}));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    constructor(config: unknown) {
      h.geminiConfig(config);
    }
    models = { generateContent: h.gemini };
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  h.openai.mockResolvedValue({
    model: 'test-model',
    choices: [{ message: { content: 'insight' } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } },
  });
  h.anthropic.mockResolvedValue({
    model: 'test-model',
    content: [{ type: 'text', text: 'insight' }],
    usage: { input_tokens: 90, output_tokens: 20, cache_read_input_tokens: 10 },
  });
  h.bedrock.mockResolvedValue({
    body: new TextEncoder().encode(
      JSON.stringify({
        content: [{ text: 'insight' }],
        usage: { input_tokens: 90, output_tokens: 20, cache_read_input_tokens: 10 },
      })
    ),
  });
  h.gemini.mockResolvedValue({
    text: 'insight',
    usageMetadata: {
      promptTokenCount: 100,
      candidatesTokenCount: 15,
      thoughtsTokenCount: 5,
      cachedContentTokenCount: 10,
    },
  });
});
afterEach(() => vi.restoreAllMocks());

describe('activity insights provider boundary', () => {
  it('settles an OpenAI dated alias response at the requested frozen price and identity', async () => {
    const { context, usage, repository } = insightsHarness(ModelBackend.OpenAI, 'gpt-4o-mini');
    h.openai.mockResolvedValue({
      model: 'gpt-4o-mini-2024-07-18',
      choices: [{ message: { content: 'insight' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } },
    });
    expect(
      await completeActivityInsights('system', 'user', 'test-key', ModelBackend.OpenAI, 'gpt-4o-mini', context)
    ).toBe('insight');
    expect(h.openai).toHaveBeenCalledOnce();
    expect(usage.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-4o-mini',
        costUsd: expect.closeTo(0.000131, 10),
        status: 'ok',
      })
    );
    expect(repository.markUnresolved).not.toHaveBeenCalled();
    expect(context.onGenerated).toHaveBeenCalledWith('insight');
  });
  it.each([
    ['gpt-4o-mini', 'gpt-4o-2024-07-18'],
    ['gpt-4o-mini-2024-07-18', 'gpt-4o-mini-2024-07-19'],
    ['gpt-4o-mini', 'gpt-4o-mini-2024-02-30'],
    ['gpt-4o-mini', 'gpt-4o-mini-9999-01-01'],
  ])('keeps contradictory OpenAI identity %s / %s unresolved', async (requested, returned) => {
    const { context, usage, repository } = insightsHarness(ModelBackend.OpenAI, requested);
    h.openai.mockResolvedValue({
      model: returned,
      choices: [{ message: { content: 'insight' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    });
    await expect(
      completeActivityInsights('system', 'user', 'test-key', ModelBackend.OpenAI, requested, context)
    ).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
    expect(repository.markUnresolved).toHaveBeenCalledOnce();
    expect(usage.recordPlatform).not.toHaveBeenCalled();
    expect(context.onGenerated).not.toHaveBeenCalled();
  });
  it('does not broaden Anthropic response identity to the OpenAI alias contract', () => {
    expect(() =>
      activityInsightsUsage(
        ModelBackend.Anthropic,
        { model: 'gpt-4o-mini-2024-07-18', usage: { input_tokens: 1, output_tokens: 1 } },
        'gpt-4o-mini'
      )
    ).toThrow('Unexpected provider model');
  });
  it.each([ModelBackend.OpenAI, ModelBackend.Anthropic, ModelBackend.Bedrock, ModelBackend.Gemini])(
    'settles actual %s usage without credits',
    async provider => {
      const harness = insightsHarness(
        provider,
        provider === ModelBackend.Bedrock ? 'anthropic.test-model' : 'test-model'
      );
      expect(
        await completeActivityInsights(
          'system',
          'user',
          'test-key',
          provider,
          harness.context.model.id,
          harness.context
        )
      ).toBe('insight');
      expect(harness.usage.recordPlatform).toHaveBeenCalledWith(
        expect.objectContaining({
          provider,
          source: 'system',
          keySource: 'platform',
          creditsCharged: 0,
          providerInputTokens: 90,
          providerOutputTokens: 20,
          cachedInputTokens: 10,
          status: 'ok',
          attribution: expect.objectContaining({ operation: 'activity_insights' }),
        })
      );
      expect(harness.context.onGenerated).toHaveBeenCalledWith('insight');
    }
  );
  it('preserves native request shapes and disables retries with an abort signal', async () => {
    for (const provider of [ModelBackend.OpenAI, ModelBackend.Anthropic, ModelBackend.Bedrock, ModelBackend.Gemini]) {
      const harness = insightsHarness(
        provider,
        provider === ModelBackend.Bedrock ? 'anthropic.test-model' : 'test-model'
      );
      await completeActivityInsights('system', 'user', 'test-key', provider, harness.context.model.id, harness.context);
    }
    expect(h.openaiConfig).toHaveBeenCalledWith(
      expect.objectContaining({ maxRetries: 0, baseURL: 'https://api.openai.com/v1' })
    );
    expect(h.openai).toHaveBeenCalledWith(
      expect.objectContaining({ temperature: 0.7, max_tokens: 500, store: false, stream: false }),
      { signal: expect.any(AbortSignal) }
    );
    expect(h.anthropicConfig).toHaveBeenCalledWith(
      expect.objectContaining({ maxRetries: 0, defaultHeaders: { 'anthropic-version': '2023-06-01' } })
    );
    expect(h.anthropic).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ role: 'user', content: 'system\n\nuser' }], max_tokens: 500 }),
      { signal: expect.any(AbortSignal) }
    );
    expect(h.anthropic.mock.calls[0][0]).not.toHaveProperty('temperature');
    expect(h.bedrockConfig).toHaveBeenCalledWith(expect.objectContaining({ maxAttempts: 1 }));
    expect(JSON.parse(h.bedrock.mock.calls[0][0].input.body)).not.toHaveProperty('temperature');
    expect(h.bedrock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ modelId: 'anthropic.test-model', body: expect.any(String) }),
      }),
      { abortSignal: expect.any(AbortSignal) }
    );
    expect(h.geminiConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        vertexai: false,
        httpOptions: expect.objectContaining({ retryOptions: { attempts: 1 } }),
      })
    );
    expect(h.gemini).toHaveBeenCalledWith({
      model: 'test-model',
      contents: 'system\n\nuser',
      config: { abortSignal: expect.any(AbortSignal) },
    });
  });
  it('preserves the legacy reasoning request and does not double-call', async () => {
    const { context } = insightsHarness();
    await completeActivityInsights('system', 'user', 'test-key', ModelBackend.OpenAI, 'test-model', context, true);
    expect(h.openai).toHaveBeenCalledTimes(1);
    expect(h.openai.mock.calls[0][0]).toMatchObject({
      reasoning_effort: 'low',
      max_completion_tokens: 2000,
      store: false,
    });
    expect(h.openai.mock.calls[0][0]).not.toHaveProperty('temperature');
  });
  it.each([
    undefined,
    { prompt_tokens: 100 },
    { prompt_tokens: -1, completion_tokens: 20 },
    { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 101 } },
    { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cache_write_tokens: 10 } },
  ])('durably fences missing/invalid usage %#', async usage => {
    const { context, repository } = insightsHarness();
    h.openai.mockResolvedValue({ model: 'test-model', choices: [{ message: { content: 'insight' } }], usage });
    await expect(
      completeActivityInsights('system', 'user', 'test-key', ModelBackend.OpenAI, 'test-model', context)
    ).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
    expect(repository.markUnresolved).toHaveBeenCalledTimes(1);
    expect(context.onGenerated).not.toHaveBeenCalled();
  });
  it('awaits financial recording and joins artifact saving even when settlement fails', async () => {
    const { context, usage } = insightsHarness();
    let finish!: () => void;
    context.onGenerated.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        })
    );
    usage.recordPlatform.mockRejectedValue(new Error('write failed') as never);
    let ended = false;
    const result = completeActivityInsights(
      'system',
      'user',
      'test-key',
      ModelBackend.OpenAI,
      'test-model',
      context
    ).finally(() => {
      ended = true;
    });
    const assertion = expect(result).rejects.toMatchObject({ reason: 'settlement_failed' });
    await vi.waitFor(() => expect(context.onGenerated).toHaveBeenCalledTimes(1));
    expect(ended).toBe(false);
    finish();
    await assertion;
    expect(h.openai).toHaveBeenCalledTimes(1);
  });
  it('rejects unsupported and unpriced model bindings before dispatch', async () => {
    const { context } = insightsHarness(ModelBackend.Bedrock, 'amazon.titan-text');
    context.model.pricing = {};
    await expect(
      completeActivityInsights('system', 'user', '', ModelBackend.Bedrock, context.model.id, context)
    ).rejects.toMatchObject({ reason: 'unpriced_model' });
    expect(h.bedrock).not.toHaveBeenCalled();
  });
  it('prices the frozen admitted model even if configuration changes during the provider call', async () => {
    const { context, usage } = insightsHarness();
    const response = await h.openai();
    h.openai.mockImplementationOnce(async () => {
      context.model.pricing[100000].input = 99;
      context.model.pricing[100000].output = 99;
      return response;
    });
    await completeActivityInsights('system', 'user', 'test-key', ModelBackend.OpenAI, 'test-model', context);
    expect(usage.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({ costUsd: expect.closeTo(0.000131, 10) })
    );
  });
  it('records known usage when successful transport output extraction fails', async () => {
    const { context, usage } = insightsHarness(ModelBackend.Gemini);
    h.gemini.mockResolvedValue({
      get text() {
        throw new Error('invalid reply block');
      },
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
    });
    expect(
      await completeActivityInsights('system', 'user', 'test-key', ModelBackend.Gemini, 'test-model', context)
    ).toBeNull();
    expect(usage.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', providerInputTokens: 100, providerOutputTokens: 20 })
    );
    expect(context.onGenerated).not.toHaveBeenCalled();
  });
  it('joins cancellation before returning an unknown-usage failure', async () => {
    const { context } = insightsHarness();
    const actualSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback, timeout, ...args) =>
      actualSetTimeout(
        callback,
        typeof timeout === 'number' && timeout >= 40_000 && timeout <= 60_000 ? 5 : timeout,
        ...args
      )) as typeof setTimeout);
    let aborted = false;
    let finish!: () => void;
    let ended = false;
    h.openai.mockImplementation(
      (_request, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              finish = () => reject(new Error('cancel joined'));
            },
            { once: true }
          );
        })
    );
    const pending = completeActivityInsights(
      'system',
      'user',
      'test-key',
      ModelBackend.OpenAI,
      'test-model',
      context
    ).finally(() => {
      ended = true;
    });
    const assertion = expect(pending).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
    await vi.waitFor(() => expect(aborted).toBe(true));
    expect(ended).toBe(false);
    finish();
    await assertion;
    expect(h.openai).toHaveBeenCalledOnce();
  });
  it('does not let artifact persistence consume the provider deadline', async () => {
    const { context, usage } = insightsHarness();
    const actualSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback, timeout, ...args) =>
      actualSetTimeout(
        callback,
        typeof timeout === 'number' && timeout >= 40_000 && timeout <= 60_000 ? 5 : timeout,
        ...args
      )) as typeof setTimeout);
    context.onGenerated.mockImplementation(() => new Promise(resolve => actualSetTimeout(resolve, 30)));
    expect(
      await completeActivityInsights('system', 'user', 'test-key', ModelBackend.OpenAI, 'test-model', context)
    ).toBe('insight');
    expect(usage.recordPlatform).toHaveBeenCalledWith(expect.objectContaining({ status: 'ok' }));
    expect(h.openai).toHaveBeenCalledOnce();
  });
  it.each(
    [ModelBackend.OpenAI, ModelBackend.Anthropic].flatMap(provider =>
      [undefined, null, '', 42, 'unverified-executed-model'].map(identity => [provider, identity] as const)
    )
  )('keeps %s usage unresolved for missing, malformed or contradictory identity %s', async (provider, identity) => {
    const { context, repository, usage } = insightsHarness(provider);
    const sdk = provider === ModelBackend.OpenAI ? h.openai : h.anthropic;
    sdk.mockResolvedValue(
      provider === ModelBackend.OpenAI
        ? {
            model: identity,
            choices: [{ message: { content: 'insight' } }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }
        : {
            model: identity,
            content: [{ type: 'text', text: 'insight' }],
            usage: { input_tokens: 10, output_tokens: 2 },
          }
    );
    await expect(
      completeActivityInsights('system', 'user', 'test-key', provider, 'test-model', context)
    ).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
    expect(repository.markUnresolved).toHaveBeenCalledOnce();
    expect(usage.recordPlatform).not.toHaveBeenCalled();
    expect(context.onGenerated).not.toHaveBeenCalled();
    expect(sdk).toHaveBeenCalledOnce();
  });
  it.each(['test-model', undefined])(
    'accepts Gemini exact modelVersion or native target when identity is omitted (%s)',
    async modelVersion => {
      const { context, usage } = insightsHarness(ModelBackend.Gemini);
      h.gemini.mockResolvedValue({
        modelVersion,
        text: 'insight',
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      });
      expect(
        await completeActivityInsights('system', 'user', 'test-key', ModelBackend.Gemini, 'test-model', context)
      ).toBe('insight');
      expect(usage.recordPlatform).toHaveBeenCalledWith(
        expect.objectContaining({ provider: ModelBackend.Gemini, model: 'test-model', status: 'ok' })
      );
    }
  );
  it.each(['unverified-executed-model', null, '', 42])(
    'fences contradictory or malformed Gemini modelVersion %s',
    async modelVersion => {
      const { context, repository, usage } = insightsHarness(ModelBackend.Gemini);
      h.gemini.mockResolvedValue({
        modelVersion,
        text: 'insight',
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
      });
      await expect(
        completeActivityInsights('system', 'user', 'test-key', ModelBackend.Gemini, 'test-model', context)
      ).rejects.toMatchObject({ reason: 'provider_usage_unresolved' });
      expect(repository.markUnresolved).toHaveBeenCalledOnce();
      expect(usage.recordPlatform).not.toHaveBeenCalled();
      expect(context.onGenerated).not.toHaveBeenCalled();
    }
  );
  it('keeps generic admission strict for Gemini and Bedrock', async () => {
    for (const provider of [ModelBackend.Gemini, ModelBackend.Bedrock]) {
      const { context, repository } = insightsHarness(provider);
      await expect(
        new PlatformCompletionMeter(context.accounting).complete(
          {} as never,
          context.model,
          [],
          {},
          async () => {},
          'generate'
        )
      ).rejects.toMatchObject({ reason: 'unsupported_provider' });
      expect(repository.register).not.toHaveBeenCalled();
    }
  });
  it('accepts exact zero usage without estimating a request', async () => {
    const { context, usage } = insightsHarness();
    h.openai.mockResolvedValue({ model: 'test-model', choices: [], usage: { prompt_tokens: 0, completion_tokens: 0 } });
    expect(
      await completeActivityInsights('system', 'user', 'test-key', ModelBackend.OpenAI, 'test-model', context)
    ).toBeNull();
    expect(usage.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({ costUsd: 0, providerInputTokens: 0, providerOutputTokens: 0 })
    );
  });
});

describe('provider usage partitions', () => {
  it('keeps Bedrock provider usage and Titan counters distinct', () => {
    expect(
      activityInsightsUsage(
        ModelBackend.Bedrock,
        { inputTextTokenCount: 100, results: [{ tokenCount: 30 }] },
        'amazon.titan'
      )
    ).toEqual({ inputTokens: 100, outputTokens: 30 });
  });
  it('preserves Anthropic cache writes and one-hour retention', () => {
    expect(
      activityInsightsUsage(
        ModelBackend.Anthropic,
        {
          model: 'test',
          usage: {
            input_tokens: 1,
            output_tokens: 2,
            cache_creation_input_tokens: 20,
            cache_creation: { ephemeral_1h_input_tokens: 12, ephemeral_5m_input_tokens: 8 },
          },
        },
        'test'
      )
    ).toMatchObject({ cacheCreationInputTokens: 20, cacheWrite1hInputTokens: 12 });
  });
});
