import { Anthropic } from '@anthropic-ai/sdk';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import { Logger } from '@bike4mind/observability';
import {
  ModelBackend,
  bedrockClientConfig,
  pricingTierForTokens,
  freezeOpenAiCacheCapability,
  type ModelInfo,
  type CompletionInfo,
} from '@bike4mind/common';
import {
  ANTHROPIC_API_VERSION_HEADERS,
  type AnthropicSamplingParams,
  decodeOpenAiUsageObservation,
  matchesOpenAIResponseModel,
  splitCacheInclusiveInput,
  type ICompletionBackend,
} from '@bike4mind/llm-adapters';
import {
  PlatformCompletionMeter,
  PlatformCompletionAccountingError,
  isPlatformCompletionAccountingError,
  type PlatformCompletionAccountingContext,
} from '../billing/platformCompletionMeter';

export interface ActivityInsightsCompletionContext {
  model: ModelInfo;
  accounting: PlatformCompletionAccountingContext;
  callKey: string;
  onGenerated: (content: string | null) => Promise<void>;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Missing provider usage');
  return value as Record<string, unknown>;
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid provider usage');
  return value;
}

function optionalCount(value: unknown): number {
  return value === undefined ? 0 : count(value);
}

export function activityInsightsUsage(provider: ModelBackend, envelope: unknown, model: string): CompletionInfo {
  const response = record(envelope);
  if (provider === ModelBackend.OpenAI) {
    if (!matchesOpenAIResponseModel(model, response.model)) throw new Error('Unexpected provider model');
  } else if ((provider === ModelBackend.Anthropic || response.model !== undefined) && response.model !== model)
    throw new Error('Unexpected provider model');
  if (provider === ModelBackend.Gemini && response.modelVersion !== undefined && response.modelVersion !== model)
    throw new Error('Unexpected provider model version');
  if (provider === ModelBackend.OpenAI) {
    const usage = record(response.usage);
    const details = usage.prompt_tokens_details === undefined ? undefined : record(usage.prompt_tokens_details);
    const observed = decodeOpenAiUsageObservation(response, {
      api: 'chat',
      terminal: true,
      attemptId: 'activity-insights',
      capability: freezeOpenAiCacheCapability({
        version: 1,
        provider: 'openai',
        endpoint: 'https://api.openai.com/v1',
        api: 'chat',
        policy: 'explicit-cache-write-v1',
        contractId: 'native-chat-activity-insights',
        chatWriteDefault: 'documented_zero',
      }),
    });
    if (
      observed.envelopeStatus !== 'terminal' ||
      observed.issues.length ||
      optionalCount(details?.cache_write_tokens) !== 0
    )
      throw new Error('Unsupported provider usage partition');
    const input = count(usage.prompt_tokens);
    const reads = optionalCount(details?.cached_tokens);
    if (reads > input) throw new Error('Invalid cache usage');
    return { ...splitCacheInclusiveInput(input, reads), outputTokens: count(usage.completion_tokens) };
  }
  if (provider === ModelBackend.Anthropic || (provider === ModelBackend.Bedrock && model.includes('anthropic'))) {
    const usage = record(response.usage);
    const creation = optionalCount(usage.cache_creation_input_tokens);
    const retention = usage.cache_creation === undefined ? undefined : record(usage.cache_creation);
    const longWrites = optionalCount(retention?.ephemeral_1h_input_tokens);
    const shortWrites = retention?.ephemeral_5m_input_tokens;
    if (longWrites > creation || (shortWrites !== undefined && count(shortWrites) + longWrites !== creation))
      throw new Error('Invalid cache retention usage');
    return {
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      cacheReadInputTokens: optionalCount(usage.cache_read_input_tokens),
      cacheCreationInputTokens: creation,
      cacheWrite1hInputTokens: longWrites,
    };
  }
  if (provider === ModelBackend.Bedrock && model.includes('amazon.titan')) {
    const results = response.results;
    if (!Array.isArray(results) || results.length !== 1) throw new Error('Invalid provider result');
    return { inputTokens: count(response.inputTextTokenCount), outputTokens: count(record(results[0]).tokenCount) };
  }
  if (provider === ModelBackend.Gemini) {
    const usage = record(response.usageMetadata);
    const input = count(usage.promptTokenCount);
    const reads = optionalCount(usage.cachedContentTokenCount);
    const output = count(usage.candidatesTokenCount) + optionalCount(usage.thoughtsTokenCount);
    if (reads > input || !Number.isSafeInteger(output)) throw new Error('Invalid provider usage');
    return { ...splitCacheInclusiveInput(input, reads), outputTokens: output };
  }
  throw new Error('Unsupported provider');
}

class ActivityInsightsMeter extends PlatformCompletionMeter {
  constructor(
    context: PlatformCompletionAccountingContext,
    private readonly admitted: ModelInfo
  ) {
    super(context);
  }

  protected override supportsProvider(model: ModelInfo): boolean {
    return (
      model.id === this.admitted.id &&
      model.backend === this.admitted.backend &&
      [ModelBackend.OpenAI, ModelBackend.Anthropic, ModelBackend.Bedrock, ModelBackend.Gemini].includes(model.backend)
    );
  }
}

export async function completeActivityInsights(
  systemPrompt: string,
  userPrompt: string,
  apiKey: string,
  provider: ModelBackend,
  model: string,
  context: ActivityInsightsCompletionContext | undefined,
  legacy = false
): Promise<string | null> {
  if (!context) throw new PlatformCompletionAccountingError('missing_context');
  const admitted = structuredClone(context.model);
  if (
    admitted.id !== model ||
    admitted.backend !== provider ||
    admitted.type !== 'text' ||
    context.accounting.attribution.operation !== 'activity_insights' ||
    ![ModelBackend.OpenAI, ModelBackend.Anthropic, ModelBackend.Bedrock, ModelBackend.Gemini].includes(provider)
  )
    throw new PlatformCompletionAccountingError('invalid_provider_binding');
  if (
    pricingTierForTokens(admitted, 0) === null ||
    Object.values(admitted.pricing).some(
      rate => !Number.isFinite(rate.input) || rate.input < 0 || !Number.isFinite(rate.output) || rate.output < 0
    )
  )
    throw new PlatformCompletionAccountingError('unpriced_model');
  if (provider === ModelBackend.Bedrock && !model.includes('anthropic') && !model.includes('amazon.titan'))
    throw new PlatformCompletionAccountingError('unsupported_provider');
  if (provider !== ModelBackend.Bedrock && !apiKey) throw new PlatformCompletionAccountingError('missing_platform_key');
  let content: string | null = null;
  let save: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined;
  const backend = {
    complete: async (_model, _messages, options, callback) => {
      let response: unknown;
      let outputFailed = false;
      let outputError: unknown;
      try {
        if (provider === ModelBackend.OpenAI) {
          const client = new OpenAI({ apiKey, maxRetries: 0, baseURL: 'https://api.openai.com/v1' });
          const result = await client.chat.completions.create(
            {
              model,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
              ],
              ...(legacy
                ? { reasoning_effort: 'low' as const, max_completion_tokens: 2000 }
                : { temperature: 0.7, max_tokens: 500 }),
              stream: false,
              store: false,
            },
            { signal: options.abortSignal }
          );
          response = result;
          content = result.choices[0]?.message?.content || null;
          if (legacy && (!content || result.choices[0]?.finish_reason === 'length'))
            Logger.globalInstance.warn('AI insights returned no usable content', {
              model,
              finishReason: result.choices[0]?.finish_reason,
            });
        } else if (provider === ModelBackend.Anthropic) {
          const client = new Anthropic({
            apiKey,
            maxRetries: 0,
            baseURL: 'https://api.anthropic.com',
            defaultHeaders: ANTHROPIC_API_VERSION_HEADERS,
          });
          // A variable, not a literal: SDK 1.x types no longer list `temperature`.
          const params: Anthropic.MessageCreateParamsNonStreaming & AnthropicSamplingParams = {
            model,
            max_tokens: 500,
            temperature: 0.7,
            messages: [{ role: 'user', content: `${systemPrompt}\n\n${userPrompt}` }],
          };
          const result = await client.messages.create(params, { signal: options.abortSignal });
          response = result;
          content = result.content[0]?.type === 'text' ? result.content[0].text : null;
        } else if (provider === ModelBackend.Bedrock) {
          const client = new BedrockRuntimeClient({ region: 'us-east-1', ...bedrockClientConfig(), maxAttempts: 1 });
          const body = model.includes('anthropic')
            ? {
                anthropic_version: 'bedrock-2023-05-31',
                max_tokens: 500,
                temperature: 0.7,
                messages: [{ role: 'user', content: `${systemPrompt}\n\n${userPrompt}` }],
              }
            : {
                inputText: `${systemPrompt}\n\n${userPrompt}`,
                textGenerationConfig: { maxTokenCount: 500, temperature: 0.7 },
              };
          const result = await client.send(new InvokeModelCommand({ modelId: model, body: JSON.stringify(body) }), {
            abortSignal: options.abortSignal,
          });
          const parsed = JSON.parse(new TextDecoder().decode(result.body));
          response = parsed;
          content = model.includes('anthropic')
            ? parsed.content?.[0]?.text || null
            : parsed.results?.[0]?.outputText || null;
        } else {
          const client = new GoogleGenAI({
            apiKey,
            vertexai: false,
            httpOptions: {
              baseUrl: 'https://generativelanguage.googleapis.com',
              retryOptions: { attempts: 1 },
            },
          });
          const result = await client.models.generateContent({
            model,
            contents: `${systemPrompt}\n\n${userPrompt}`,
            config: { abortSignal: options.abortSignal },
          });
          response = result;
          content = result.text ?? null;
        }
      } catch (error) {
        if (response === undefined) throw error;
        outputFailed = true;
        outputError = error;
      }
      let usage: CompletionInfo;
      try {
        usage = activityInsightsUsage(provider, response, model);
      } catch (error) {
        await callback([], undefined);
        throw error;
      }
      await callback([content], usage);
      if (outputFailed) throw outputError;
      save = Promise.resolve()
        .then(() => context.onGenerated(content))
        .then(
          () => ({ ok: true as const }),
          error => ({ ok: false as const, error })
        );
    },
  } satisfies Pick<ICompletionBackend, 'complete'>;
  let failed = false;
  let failure: unknown;
  try {
    await new ActivityInsightsMeter(context.accounting, admitted).complete(
      backend as ICompletionBackend,
      admitted,
      [],
      {},
      async () => {},
      context.callKey
    );
  } catch (error) {
    failed = true;
    failure = error;
  }
  const saved = save ? await save : undefined;
  if (failed && isPlatformCompletionAccountingError(failure)) throw failure;
  if (saved && !saved.ok)
    throw new PlatformCompletionAccountingError('result_persistence_failed', undefined, { cause: saved.error });
  if (failed) {
    Logger.globalInstance.error('Error generating AI insights:', failure);
    return null;
  }
  if (!saved) throw new PlatformCompletionAccountingError('missing_generated_result');
  return content;
}
