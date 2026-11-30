import { getAbortAwareRetrySignal, reportUsageOnAbort, retryAbortAware } from './abortAwareRetry';
import {
  ARTIFACT_REMOVED_PLACEHOLDER,
  ChatModels,
  createThinkMarkerEscaper,
  escapeThinkMarkers,
  ImageModels,
  IMessage,
  ModelBackend,
  PermissionDeniedError,
  publishesCacheReadRate,
  stripToolArtifactMarkup,
  type CacheUsageStats,
  type ModelInfo,
} from '@bike4mind/common';
import { stripToolDependentMessages } from './toolPairingUtils';
import { appendCacheInclusiveTurn, cachedTokensFromUsage, splitCacheInclusiveInput } from './cacheInclusiveUsage';
import OpenAI from 'openai';
import { providerFetchOptions } from './providerDispatcher';
import { ChatCompletionChunk, ChatCompletionCreateParams } from 'openai/resources';
import { Stream } from 'openai/streaming';
import { Logger } from '@bike4mind/observability';
import { executeToolsBatch, shouldEndTurnAfterTools, toolFailureLogLevel } from './executeToolsBatch';
import { attachPreToolText } from './replayPreToolText';
import { recordToolResult, type RecordableToolUse } from './recordToolResult';
import {
  declaredArtifactType,
  createRecursiveArtifactGuard,
  handleToolResultStreaming,
  stripUnstreamedToolResult,
} from './toolStreamingHelper';
import {
  CompletionInfo,
  DEFAULT_MAX_TOOL_CALLS,
  IChoiceEndToolUse,
  ICompletionBackend,
  ICompletionOptionTools,
  ICompletionOptions,
} from './backend';
import { getCachingAdapter, logCacheStats } from './caching/adapters';
import { convertMessagesToOpenAIFormat } from './messageFormatConverter';
import {
  appendIdentityReminderToMessages,
  buildIdentityReminder,
  shouldOmitIdentityReminder,
} from './identityReminder';
import { injectJsonSchemaInstruction, isBestEffortJsonSchema } from './responseFormatHelpers';
import { normalizeOpenAIFinishReason } from './stopReason';
import { DispatchModel } from './dispatchModel';

/**
 * Billed output tokens of one xAI usage object. xAI reports reasoning tokens apart from, not inside,
 * completion_tokens: its chat-completions reference response has 32 prompt + 9 completion + 94
 * reasoning = 135 total_tokens. Reasoning bills at the output rate, so reading completion_tokens
 * alone drops it. @see https://docs.x.ai/developers/rest-api-reference/inference/chat-completions
 */
const xaiOutputTokens = (
  usage: { completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } } | undefined | null
): number => (usage?.completion_tokens || 0) + (usage?.completion_tokens_details?.reasoning_tokens || 0);

export class XAIBackend implements ICompletionBackend {
  private _baseUrl = 'https://api.x.ai/v1';
  private _api: OpenAI;
  private logger: Logger;
  public currentModel: string = '';
  /** Catalog view of the model being completed; see DispatchModel. */
  private readonly _dispatch = new DispatchModel();

  setDispatchModel(info: ModelInfo): void {
    this._dispatch.set(info);
  }

  constructor(apiKey: string, logger?: Logger) {
    if (!apiKey) {
      throw new Error('XAI API key is required');
    }
    this._api = new OpenAI({ apiKey, baseURL: this._baseUrl, fetchOptions: providerFetchOptions() });
    this.logger = logger ?? new Logger();
  }

  async getModelInfo(): Promise<ModelInfo[]> {
    return [
      {
        id: ChatModels.GROK_4_7,
        type: 'text' as const,
        name: 'Grok 4.7',
        backend: ModelBackend.XAI,
        contextWindow: 500000,
        max_tokens: 128000,
        can_stream: true,
        pricing: {
          // Tiered on prompt size like Grok 4.5, but cache reads are 0.25x input, not 4.5's 0.15x.
          // @see https://docs.x.ai/developers/models
          200000: { input: 2 / 1000000, output: 6 / 1000000, cache_read: 0.5 / 1000000 },
          500000: { input: 4 / 1000000, output: 12 / 1000000, cache_read: 1 / 1000000 },
        },
        can_think: true,
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        releaseDate: '2026-09-21',
        description:
          "xAI's Grok 4.7 reasoning model. 500K context window with vision, tool use, and extended reasoning.",
      },
      {
        id: ChatModels.GROK_4_5,
        type: 'text' as const,
        name: 'Grok 4.5',
        backend: ModelBackend.XAI,
        contextWindow: 500000,
        max_tokens: 128000,
        can_stream: true,
        pricing: {
          // Tiered on prompt size. < 200K: $2 / 1M in, $6 / 1M out, $0.30 / 1M cache read.
          // >= 200K: $4 / 1M in, $12 / 1M out, $0.60 / 1M cache read. Cache read is 0.15x input,
          // not the 0.1x default; the docs page lists all three rates per tier.
          // Known edge: pricingTierForTokens picks the first key >= the prompt, so a prompt of
          // exactly 200,000 tokens bills this lower tier while xAI bills it at the higher rate.
          // Kept at 200000 so model discovery's planLadder matches LiteLLM's 200000 breakpoint.
          // @see https://docs.x.ai/developers/models
          200000: { input: 2 / 1000000, output: 6 / 1000000, cache_read: 0.3 / 1000000 },
          500000: { input: 4 / 1000000, output: 12 / 1000000, cache_read: 0.6 / 1000000 },
        },
        can_think: true,
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        releaseDate: '2026-07-08',
        description:
          "xAI's Grok 4.5 reasoning model. 500K context window with vision, tool use, and extended reasoning.",
      },
      {
        id: ChatModels.GROK_4,
        type: 'text' as const,
        name: 'Grok 4',
        backend: ModelBackend.XAI,
        contextWindow: 256000,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $3.00 / 1M Input tokens, $15.00 / 1M Output tokens. @see https://docs.x.ai/developers/models
          256000: { input: 3 / 1000000, output: 15 / 1000000 },
        } as Record<number, { input: number; output: number }>,
        can_think: true,
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        description:
          "xAI's Grok 4 reasoning model. Strong at complex problem-solving, coding, math, and multimodal understanding with a 256K context window. Grok 4.5 is newer, cheaper, and has a larger context window.",
      },
      {
        id: ChatModels.GROK_3,
        type: 'text' as const,
        name: 'Grok 3',
        backend: ModelBackend.XAI,
        contextWindow: 131072,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $3 / 1M Input tokens, $15 / 1M Output tokens. @see https://docs.x.ai/docs/models#models-and-pricing
          131072: { input: 3 / 1000000, output: 15 / 1000000 },
        } as Record<number, { input: number; output: number }>,
        can_think: false,
        supportsVision: false,
        supportsTools: true,
        supportsImageVariation: false,
        description:
          "xAI's legacy Grok 3 model. Superseded by Grok 4.5, which is cheaper and adds reasoning, vision, and a 500K context window. No longer recommended.",
        // Superseded by Grok 4.5 on every axis including price. Grok 3 still resolves upstream,
        // so this date is what removes it from the picker; resolveDeprecatedModelId upgrades
        // sessions already pinned to it.
        deprecationDate: '2026-07-25',
      },
      {
        id: ChatModels.GROK_3_FAST,
        type: 'text' as const,
        name: 'Grok 3 Fast',
        backend: ModelBackend.XAI,
        contextWindow: 131072,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $5 / 1M Input tokens, $25 / 1M Output tokens. @see https://docs.x.ai/docs/models#models-and-pricing
          131072: { input: 5 / 1000000, output: 25 / 1000000 },
        } as Record<number, { input: number; output: number }>,
        can_think: false,
        supportsVision: false,
        supportsTools: true,
        supportsImageVariation: false,
        description:
          "xAI's Grok 3 model optimized for speed. Same underlying capabilities as Grok 3 but served on faster infrastructure for significantly reduced response times.",
        deprecationDate: '2025-09-15',
      },
      {
        id: ChatModels.GROK_3_MINI,
        type: 'text' as const,
        name: 'Grok 3 Mini',
        backend: ModelBackend.XAI,
        contextWindow: 131072,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $0.30 / 1M Input tokens, $0.50 / 1M Output tokens. @see https://docs.x.ai/docs/models#models-and-pricing
          131072: { input: 0.3 / 1000000, output: 0.5 / 1000000 },
        } as Record<number, { input: number; output: number }>,
        can_think: true,
        supportsVision: false,
        supportsTools: true,
        supportsImageVariation: false,
        description:
          "xAI's lightweight reasoning model with thinking capabilities. Fast, smart, and cost-effective for logic-based tasks. Raw thinking traces are accessible.",
      },
      {
        id: ChatModels.GROK_3_MINI_FAST,
        type: 'text' as const,
        name: 'Grok 3 Mini Fast',
        backend: ModelBackend.XAI,
        contextWindow: 131072,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $0.60 / 1M Input tokens, $4 / 1M Output tokens. @see https://docs.x.ai/docs/models#models-and-pricing
          131072: { input: 0.6 / 1000000, output: 4 / 1000000 },
        } as Record<number, { input: number; output: number }>,
        can_think: true,
        supportsVision: false,
        supportsTools: true,
        supportsImageVariation: false,
        description:
          "xAI's speed-optimized Grok 3 Mini with thinking capabilities. Same model as Grok 3 Mini but with significantly faster response times.",
        deprecationDate: '2025-09-15',
      },
      {
        id: ChatModels.GROK_2_VISION,
        type: 'text' as const,
        name: 'Grok 2 Vision',
        backend: ModelBackend.XAI,
        contextWindow: 32768,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $2.00 / 1M Input tokens, $10.00 / 1M Output tokens. @see https://docs.x.ai/docs/models#models-and-pricing
          8192: { input: 2.0 / 1000000, output: 10.0 / 1000000 },
        } as Record<number, { input: number; output: number }>,
        can_think: false,
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        description:
          "xAI's multimodal Grok 2 model with vision capabilities. Processes both images and text for tasks requiring visual understanding.",
        deprecationDate: '2025-09-15',
      },
      {
        id: ChatModels.GROK_2,
        type: 'text' as const,
        name: 'Grok 2',
        backend: ModelBackend.XAI,
        contextWindow: 131072,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $2.00 / 1M Input tokens, $10.00 / 1M Output tokens. @see https://docs.x.ai/docs/models#models-and-pricing
          131072: { input: 2.0 / 1000000, output: 10.0 / 1000000 },
        } as Record<number, { input: number; output: number }>,
        can_think: false,
        supportsVision: false,
        supportsTools: true,
        supportsImageVariation: false,
        description: "xAI's legacy Grok 2 model with a 131K context window. Superseded by Grok 4.5.",
        deprecationDate: '2025-09-15',
      },
      {
        id: ChatModels.GROK_BETA,
        type: 'text' as const,
        name: 'Grok Beta',
        backend: ModelBackend.XAI,
        contextWindow: 32768,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $5.00 / 1M Input tokens, $15.00 / 1M Output tokens. @see https://docs.x.ai/docs/models#models-and-pricing
          131072: { input: 5 / 1000000, output: 15 / 1000000 },
        } as Record<number, { input: number; output: number }>,
        can_think: false,
        supportsVision: false,
        supportsTools: true,
        supportsImageVariation: false,
        deprecationDate: '2025-09-15', // Deprecated - same as Grok 3 Fast and Grok 2 Vision
        description: "xAI's legacy beta text model. No longer recommended - use Grok 4.5 instead.",
      },
      {
        id: ChatModels.GROK_VISION_BETA,
        type: 'text' as const,
        name: 'Grok Vision Beta',
        backend: ModelBackend.XAI,
        contextWindow: 32768,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $5.00 / 1M Input tokens, $15.00 / 1M Output tokens. @see https://docs.x.ai/docs/models#models-and-pricing
          8192: { input: 5 / 1000000, output: 15 / 1000000 },
        } as Record<number, { input: number; output: number }>,
        can_think: false,
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        deprecationDate: '2025-09-15', // Deprecated - same as Grok 3 Fast and Grok 2 Vision
        description:
          "xAI's legacy beta multimodal model with vision capabilities. Use Grok 4.5 instead, which also supports vision.",
      },
      // XAI Image Models
      {
        id: ImageModels.GROK_IMAGINE_IMAGE_QUALITY,
        type: 'image',
        name: 'Grok Imagine (Quality)',
        backend: ModelBackend.XAI,
        contextWindow: 10000,
        max_tokens: 10000,
        supportsImageVariation: false,
        pricing: {
          // xAI Grok Imagine Quality pricing: $0.055 per image (https://docs.x.ai/docs/models)
          1: { input: 0.055, output: 0 },
        },
        description: 'xAI Grok Imagine (Quality) - Text-to-image generation via the xAI Imagine API.',
        rank: 10,
      },
    ];
  }

  async complete(
    model: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>,
    callback: (text: (string | null | undefined)[], completionInfo: CompletionInfo) => Promise<void>,
    toolsUsed: Array<RecordableToolUse> = []
  ): Promise<void> {
    const retrySignal = getAbortAwareRetrySignal(options);
    this.currentModel = model;
    options = {
      temperature: 0.9,
      ...options,
    };

    // Tool chaining safeguard: Track and limit recursive tool calls
    const toolCallCount = options._internal?.toolCallCount ?? 0;

    // Multi-turn token accumulators. Each xAI API call (every recursive tool
    // round-trip) is billed independently, so we add each turn's usage and
    // emit the running total. cliCompletions' assign-not-add wrappedOnChunk
    // means the last cb's tokens win - emitting accum+thisTurn keeps the
    // running total across recursive turns.
    const accumInputTokens = options._internal?.accumInputTokens ?? 0;
    const accumOutputTokens = options._internal?.accumOutputTokens ?? 0;
    // Cache reads accumulate alongside the CACHE-INCLUSIVE accumInputTokens; usageSoFar splits them.
    const accumCacheReadTokens = options._internal?.accumCacheReadTokens ?? 0;
    const accumTurnUsage = options._internal?.accumTurnUsage;

    // Check if we've exceeded the tool call limit (only when there are tools to execute).
    // Honor a per-request override (a surface-set maxToolCalls); else the default.
    const maxToolCalls = options._internal?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    if (toolCallCount >= maxToolCalls && options.tools?.length) {
      this.logger.warn(`⚠️ Max tool calls limit (${maxToolCalls}) reached. Disabling tools to prevent infinite loops.`);
      // Remove tools when limit is hit and continue, preserving _internal settings
      await this.complete(
        model,
        // Tools are going away, so the prompts that order the model to use one have to go with them.
        stripToolDependentMessages(messages),
        {
          ...options,
          tools: undefined,
          _internal: options._internal, // Preserve any internal settings
        },
        callback,
        toolsUsed
      );
      return;
    }

    const rawTools = options.tools as unknown;
    const normalizedTools = Array.isArray(rawTools)
      ? (rawTools as ICompletionOptionTools[])
      : rawTools
        ? [rawTools as ICompletionOptionTools]
        : undefined;
    options.tools = normalizedTools;

    // Best-effort response_format support: xAI's structured-output
    // is OpenAI-compatible-ish but inconsistent across grok variants, so we
    // degrade by injecting a system-level JSON Schema instruction and report
    // responseFormatMode: 'best-effort' so callers know to post-validate.
    const messagesWithFormat = injectJsonSchemaInstruction(messages, options.responseFormat);
    const bestEffortFormat = isBestEffortJsonSchema(options.responseFormat);

    // Base parameters that work for all models
    const parameters: ChatCompletionCreateParams = {
      model,
      messages: this.formatMessages(messagesWithFormat, model, options),
      temperature: options.temperature ?? 0.9,
    };

    // Add parameters conditionally based on model type
    // Determine if we can use streaming based on n parameter
    // OpenAI API doesn't support streaming with n > 1
    const useStreaming = options.stream && (!options.n || options.n === 1);

    // Non-O1 models support these parameters
    Object.assign(parameters, {
      top_p: options.topP,
      // n is only used for non-streaming completions. 1 is the default.
      // We can work on a workaround later by using multiple streams.
      // Use requested n value, but ensure it's at least 1
      n: options.n || 1,
      stop: options.stop,
      presence_penalty: options.presencePenalty,
      frequency_penalty: options.frequencyPenalty,
      stream: useStreaming,
      max_tokens: options.maxTokens,
      ...(useStreaming && { stream_options: { include_usage: true } }),
    });

    if (options.tools?.length) {
      parameters.tools = this.formatTools(options.tools);
    }

    // Check thinking support once at the beginning
    const supportsThinking = await this.modelSupportsThinking(model);

    // xAI's prompt_tokens include the cached prefix. Without a published cache rate the cached
    // tokens stay in inputTokens: getTextModelCost's 0.1x default is Anthropic's discount, not xAI's.
    // Gated on the catalog-priced record when there is one, the record settlement prices with.
    const forwardsCacheReads = publishesCacheReadRate(
      this._dispatch.for(model) ?? (await this.getModelInfo()).find(m => m.id === model)
    );
    const turnCacheReads = (usage: unknown): number =>
      forwardsCacheReads ? cachedTokensFromUsage(usage as Record<string, unknown> | undefined) : 0;
    // Running totals plus this request, and this request appended to the per-request breakdown.
    const usageSoFar = (turnPromptTokens: number, turnCacheReadTokens: number, turnOutputTokens: number) => ({
      ...splitCacheInclusiveInput(accumInputTokens + turnPromptTokens, accumCacheReadTokens + turnCacheReadTokens),
      outputTokens: accumOutputTokens + turnOutputTokens,
      turnUsage: appendCacheInclusiveTurn(accumTurnUsage, turnPromptTokens, turnCacheReadTokens, turnOutputTokens),
    });

    // Check if thinking is enabled in options
    const thinkingEnabled = supportsThinking && (options as any).thinking?.enabled === true;

    // Add xAI-specific headers for caching (optional conversation ID for cache affinity)
    const cacheStrategy = options.cacheStrategy;
    let headers: Record<string, string> = {};
    if (cacheStrategy?.enableCaching) {
      const adapter = getCachingAdapter(ModelBackend.XAI);
      headers = adapter.getHeaders?.(cacheStrategy) || {};

      if (headers['x-grok-conv-id']) {
        this.logger.debug('[xAI] Using conversation ID for cache affinity', {
          conversationId: headers['x-grok-conv-id'],
        });
      }
    }

    const create = () =>
      this._api.chat.completions.create(parameters, {
        signal: options.abortSignal,
        ...(retrySignal ? { maxRetries: 0 } : {}),
        headers,
      });
    const response = retrySignal ? await retryAbortAware(create, retrySignal) : await create();
    let inputTokens = 0;
    let outputTokens = 0;

    if (!(response instanceof Stream)) {
      if (retrySignal?.aborted) {
        await reportUsageOnAbort(
          retrySignal,
          callback,
          response.usage
            ? usageSoFar(response.usage.prompt_tokens, turnCacheReads(response.usage), xaiOutputTokens(response.usage))
            : undefined
        );
      }
      const streamedText: string[] = [];
      const responseUsage = () =>
        usageSoFar(response.usage?.prompt_tokens || 0, turnCacheReads(response.usage), xaiOutputTokens(response.usage));

      // Ensure response.choices exists and has elements
      if (!response.choices || response.choices.length === 0) {
        throw new Error('No choices returned from OpenAI API');
      }

      for (const c of response.choices) {
        if (!c.message) continue; // Skip if message is undefined

        // Handle reasoning content for thinking models (only if thinking is enabled)
        if (thinkingEnabled && (c.message as any).reasoning_content) {
          const reasoningContent = (c.message as any).reasoning_content;
          streamedText[c.index] = `<think>${escapeThinkMarkers(reasoningContent)}</think>${c.message.content || ''}`;
          continue;
        }

        if (!retrySignal && c.message.tool_calls && c.message.tool_calls.length > 0) {
          // Track all tools first
          for (const toolCall of c.message.tool_calls) {
            if (toolCall.type !== 'function') continue;
            if (toolCall.function.arguments) {
              toolsUsed.push({
                name: toolCall.function.name,
                arguments: toolCall.function.arguments,
                id: toolCall.id,
              });
            }
          }

          // Check if we should execute tools or just report them
          if (options.executeTools !== false) {
            // Resolve all executable function tool calls
            type ResolvedTool = {
              id: string;
              name: string;
              parameters: string;
              parsedParams: Record<string, unknown>;
              toolFn: (params: Record<string, unknown>) => Promise<{ toString(): string }>;
            };
            const resolvedTools: ResolvedTool[] = [];
            for (const toolCall of c.message.tool_calls) {
              if (toolCall.type !== 'function' || !toolCall.function.arguments) continue;
              const toolFn = options.tools?.find(t => t.toolSchema.name === toolCall.function.name)?.toolFn;
              if (!toolFn) continue;
              try {
                const parsedParams = JSON.parse(toolCall.function.arguments);
                resolvedTools.push({
                  id: toolCall.id,
                  name: toolCall.function.name,
                  parameters: toolCall.function.arguments,
                  parsedParams,
                  toolFn,
                });
              } catch {
                this.logger.warn(`JSON parse error for ${toolCall.function.name} arguments`);
                const entry = toolsUsed.find(t => t.name === toolCall.function.name && t.id === toolCall.id);
                if (entry) entry.arguments = '{}';
                recordToolResult(
                  toolsUsed,
                  { id: toolCall.id, name: toolCall.function.name },
                  'Error: Tool arguments were malformed and could not be parsed.',
                  false
                );
              }
            }

            // Execute tools - parallel by default, sequential when opted out
            const parallelEnabled = options.parallelToolExecution !== false;

            type ToolPayload = { id: string; name: string; parameters: string; result: { toString(): string } };

            this.logger.debug('[Tool Execution] Executing tools (xAI non-streaming)', {
              mode: parallelEnabled && resolvedTools.length > 1 ? 'parallel' : 'sequential',
              toolNames: resolvedTools.map(t => t.name),
            });

            const batchOutcomes = await executeToolsBatch<ToolPayload>(
              resolvedTools.map(({ id, name, parameters, parsedParams, toolFn }) => async () => {
                const result = await toolFn(parsedParams);
                return { id, name, parameters, result };
              }),
              { parallel: parallelEnabled, maxConcurrency: options.maxParallelTools }
            );

            type ToolOutcome =
              | { ok: true; id: string; name: string; parameters: string; result: { toString(): string } }
              | { ok: false; id: string; name: string; parameters: string; error: unknown };

            const outcomes: ToolOutcome[] = batchOutcomes.map((outcome, i) =>
              outcome.ok
                ? { ok: true as const, ...outcome.result }
                : {
                    ok: false as const,
                    id: resolvedTools[i].id,
                    name: resolvedTools[i].name,
                    parameters: resolvedTools[i].parameters,
                    error: outcome.error,
                  }
            );

            // The single shared guard for this whole recursive chain - see
            // createRecursiveArtifactGuard. Only the level that creates it flushes it.
            const inheritedArtifactGuard = options._internal?.artifactGuard;
            let artifactGuard = inheritedArtifactGuard;

            // Inject results in original order
            for (const outcome of outcomes) {
              if (outcome.ok) {
                // For tools that return artifacts (like recharts), stream the result directly -
                // xAI never echoes the tool result verbatim once it is stripped below, so
                // without this the client never sees the artifact at all.
                let emitted = false;
                await handleToolResultStreaming(
                  outcome.name,
                  outcome.result,
                  async (results, artifactInfo) => {
                    emitted = true;
                    if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
                    await artifactGuard.emitArtifact(results, { toolsUsed, ...artifactInfo });
                  },
                  declaredArtifactType(options.tools, outcome.name)
                );
                const resultStr = stripUnstreamedToolResult(outcome.name, outcome.result.toString(), emitted);
                recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, resultStr, true);
                this.pushToolMessages(
                  messages,
                  { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
                  resultStr
                );
              } else {
                if (outcome.error instanceof PermissionDeniedError) throw outcome.error;
                const errorMessage = outcome.error instanceof Error ? outcome.error.message : 'Unknown error';
                // The tool layer leaves the failure log to the adapter: warn for expected refusals, error otherwise.
                this.logger[toolFailureLogLevel(outcome.error)]('[Tool Execution] Tool failed', {
                  toolName: outcome.name,
                  error: errorMessage,
                });
                const observation = stripToolArtifactMarkup(
                  `Error processing ${outcome.name} tool: ${errorMessage}`,
                  ARTIFACT_REMOVED_PLACEHOLDER
                );
                recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, observation, false);
                this.pushToolMessages(
                  messages,
                  { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
                  observation
                );
              }
            }

            const roundText = c.message.content || '';
            const requestedToolNames = c.message.tool_calls.flatMap(toolCall =>
              toolCall.type === 'function' ? [toolCall.function.name] : []
            );
            if (shouldEndTurnAfterTools(requestedToolNames, options.tools, roundText)) {
              this.logger.info('[Tool Execution] Ending turn: only end-of-turn tools ran', {
                model,
                toolsExecuted: requestedToolNames,
              });
              // Text is not emitted before tools in this path, so it rides on the terminal frame.
              await (artifactGuard?.callback ?? callback)([roundText], {
                toolsUsed,
                ...responseUsage(),
                stopReason: 'tool_use',
              });
              if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
              return;
            }

            // One recursive call after all tools - keep tools for chaining.
            // Carry this turn's tokens forward so the terminal recursive call
            // emits the full multi-turn billable total to cb.
            await this.complete(
              model,
              messages,
              {
                ...options,
                _internal: {
                  ...options._internal,
                  toolCallCount: toolCallCount + 1,
                  accumInputTokens: accumInputTokens + (response.usage?.prompt_tokens || 0),
                  accumOutputTokens: accumOutputTokens + xaiOutputTokens(response.usage),
                  accumCacheReadTokens: accumCacheReadTokens + turnCacheReads(response.usage),
                  accumTurnUsage: responseUsage().turnUsage,
                  artifactGuard,
                },
              },
              artifactGuard?.callback ?? callback,
              toolsUsed
            );

            // Only the level that created the guard (none inherited on entry) flushes it - an
            // inherited guard belongs to an ancestor, which flushes it after this whole subtree
            // (including this call) has fully resolved.
            if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
            return; // Exit after handling all tools
          } else {
            // New behavior: just pass tool calls through callback, don't execute.
            // Terminal leaf - emit accumulated total plus this turn's tokens.
            this.logger.debug(`[Tool Execution] executeTools=false, passing tool calls to callback`);
            await callback([null], {
              ...responseUsage(),
              toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
            });
            return; // Exit after passing tools
          }
        } else {
          streamedText[c.index] = c.message.content || '';
        }
      }

      // Extract cache stats if caching is enabled (xAI caching is automatic)
      let cacheStats: CacheUsageStats | undefined;
      if (cacheStrategy?.enableCaching && response.usage) {
        const adapter = getCachingAdapter(ModelBackend.XAI);
        cacheStats = adapter.extractCacheStats(response as unknown as Record<string, unknown>, model);

        if (cacheStats) {
          logCacheStats(this.logger, cacheStats, { streaming: false });
        }
      }

      // Terminal turn - no choice had tool_calls (we'd have returned above).
      // Emit accum + this turn's tokens.
      const finishReason = normalizeOpenAIFinishReason(response.choices[0]?.finish_reason);
      const completionInfo = {
        ...responseUsage(),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        cacheStats,
        ...(bestEffortFormat ? { responseFormatMode: 'best-effort' as const } : {}),
        ...(finishReason ? { stopReason: finishReason } : {}),
      };
      await callback(streamedText, completionInfo);
      retrySignal?.throwIfAborted();
      return;
    }

    const func: { name?: string; id?: string; parameters?: string }[] = [];
    let isInThinkingBlock = false;
    const reasoningEscaper = createThinkMarkerEscaper();
    let cachedTokensFromStream = 0; // Track cached tokens from streaming chunks
    // Only the billed share: zero unless the model publishes a cache rate (turnCacheReads).
    const streamCacheReads = () => (forwardsCacheReads ? cachedTokensFromStream : 0);
    // Keep the last non-null finish_reason (mirrors anthropicBackend's stopReason
    // capture) - the terminal chunk of a round carries it, earlier chunks don't.
    let streamFinishReason: string | undefined;
    // This round's answer text (not reasoning), for shouldEndTurnAfterTools.
    let streamedRoundText = '';

    for await (const chunk of response) {
      const streamedText: string[] = [];
      if (chunk.usage) {
        inputTokens = Math.max(inputTokens, chunk.usage?.prompt_tokens || 0);
        outputTokens = Math.max(outputTokens, xaiOutputTokens(chunk.usage));
        // xAI reports cache hits under prompt_tokens_details.cached_tokens (OpenAI's shape).
        cachedTokensFromStream = Math.max(cachedTokensFromStream, cachedTokensFromUsage(chunk.usage));
      }

      chunk?.choices.forEach((c: ChatCompletionChunk.Choice) => {
        if (c.finish_reason) {
          streamFinishReason = c.finish_reason;
        }

        // Handle reasoning content for thinking models (only if thinking is enabled)
        if (thinkingEnabled && (c.delta as any).reasoning_content) {
          const escapedReasoning = reasoningEscaper.push((c.delta as any).reasoning_content);
          if (!isInThinkingBlock) {
            isInThinkingBlock = true;
            streamedText[c.index] = '<think>' + escapedReasoning;
          } else {
            streamedText[c.index] = escapedReasoning;
          }
          return;
        }

        // Handle end of reasoning content
        if (isInThinkingBlock && c.delta.content && !(c.delta as any).reasoning_content) {
          isInThinkingBlock = false;
          streamedRoundText += c.delta.content;
          streamedText[c.index] = reasoningEscaper.flush() + '</think>' + (c.delta.content || '');
          return;
        }

        c.delta.tool_calls?.map((tool: ChatCompletionChunk.Choice.Delta.ToolCall) => {
          func[tool.index] ||= {};
          func[tool.index].name ||= tool.function?.name;
          func[tool.index].id ||= tool.id;
          func[tool.index].parameters ??= '';
          func[tool.index].parameters += tool.function?.arguments || '';
        });

        if (func.length > 0) return;

        streamedRoundText += c.delta.content || '';
        streamedText[c.index] = c.delta.content || '';
      });

      // Emit accum + this turn's running tokens so wrappedOnChunk
      // (assign-not-add) ends each turn at the cumulative cross-turn total.
      const normalizedFinishReason = normalizeOpenAIFinishReason(streamFinishReason);
      await callback(streamedText, {
        ...usageSoFar(inputTokens, streamCacheReads(), outputTokens),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        ...(normalizedFinishReason ? { stopReason: normalizedFinishReason } : {}),
      });
    }

    // Close a <think> block left open because the stream ended on reasoning with no
    // following prose - a reasoning-to-tool turn. Without this the escaper's held-back
    // partial marker is lost when the tool recursion creates a fresh reasoningEscaper.
    if (isInThinkingBlock) {
      await callback([reasoningEscaper.flush() + '</think>'], {
        ...usageSoFar(inputTokens, streamCacheReads(), outputTokens),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
      });
      isInThinkingBlock = false;
    }

    // Extract cache stats after streaming completes (xAI caching is automatic)
    let cacheStats: CacheUsageStats | undefined;
    if (cacheStrategy?.enableCaching && inputTokens > 0) {
      const adapter = getCachingAdapter(ModelBackend.XAI);
      // Create a response object with usage info for cache stats extraction
      const mockResponse = {
        usage: {
          prompt_tokens: inputTokens,
          completion_tokens: outputTokens,
          prompt_tokens_details: { cached_tokens: cachedTokensFromStream },
        },
      };
      cacheStats = adapter.extractCacheStats(mockResponse, model);

      if (cacheStats) {
        logCacheStats(this.logger, cacheStats, { streaming: true });
      }
    }

    // Best-effort response_format on streaming path with no tool calls:
    // emit a final empty cb so the SSE consumer sees responseFormatMode on the
    // last frame. The per-chunk cb above already delivered the JSON content.
    if (bestEffortFormat && func.length === 0) {
      await callback([], {
        ...usageSoFar(inputTokens, streamCacheReads(), outputTokens),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        responseFormatMode: 'best-effort',
      });
    }

    if (func.length > 0) {
      // Track all tool usage first (allow empty parameters)
      for await (const tool of func) {
        const { name, parameters, id } = tool;
        if (name) {
          toolsUsed.push({
            name,
            arguments: parameters || '{}',
            id,
          });
        }
      }

      // Check if we should execute tools or just report them
      if (options.executeTools !== false) {
        // Resolve all executable function tool calls
        type ResolvedTool = {
          id: string;
          name: string;
          parameters: string;
          parsedParams: Record<string, unknown>;
          toolFn: (params: Record<string, unknown>) => Promise<{ toString(): string }>;
        };
        const resolvedTools: ResolvedTool[] = [];
        for (const tool of func) {
          const { id, name } = tool;
          if (!id || !name) continue;
          const parameters = tool.parameters || '{}';
          const toolFn = options.tools?.find(t => t.toolSchema.name === name)?.toolFn;
          if (!toolFn) continue;
          try {
            const parsedParams = JSON.parse(parameters);
            resolvedTools.push({ id, name, parameters, parsedParams, toolFn });
          } catch {
            this.logger.warn(`JSON parse error for ${name} arguments (streaming)`);
            const entry = toolsUsed.find(t => t.name === name && t.id === id);
            if (entry) entry.arguments = '{}';
            recordToolResult(
              toolsUsed,
              { id, name },
              'Error: Tool arguments were malformed and could not be parsed.',
              false
            );
          }
        }

        // Execute tools - parallel by default, sequential when opted out
        const parallelEnabled = options.parallelToolExecution !== false;

        type ToolPayloadStream = { id: string; name: string; parameters: string; result: { toString(): string } };

        this.logger.debug('[Tool Execution] Executing tools (xAI streaming)', {
          mode: parallelEnabled && resolvedTools.length > 1 ? 'parallel' : 'sequential',
          toolNames: resolvedTools.map(t => t.name),
        });

        const batchOutcomesStream = await executeToolsBatch<ToolPayloadStream>(
          resolvedTools.map(({ id, name, parameters, parsedParams, toolFn }) => async () => {
            const result = await toolFn(parsedParams);
            return { id, name, parameters, result };
          }),
          { parallel: parallelEnabled, maxConcurrency: options.maxParallelTools }
        );

        type ToolOutcome =
          | { ok: true; id: string; name: string; parameters: string; result: { toString(): string } }
          | { ok: false; id: string; name: string; parameters: string; error: unknown };

        const outcomes: ToolOutcome[] = batchOutcomesStream.map((outcome, i) =>
          outcome.ok
            ? { ok: true as const, ...outcome.result }
            : {
                ok: false as const,
                id: resolvedTools[i].id,
                name: resolvedTools[i].name,
                parameters: resolvedTools[i].parameters,
                error: outcome.error,
              }
        );

        const inheritedArtifactGuard = options._internal?.artifactGuard;
        let artifactGuard = inheritedArtifactGuard;

        // Inject results in original order
        const roundMessagesStart = messages.length;
        for (const outcome of outcomes) {
          if (outcome.ok) {
            // For tools that return artifacts (like recharts), stream the result directly -
            // xAI never echoes the tool result verbatim once it is stripped below, so
            // without this the client never sees the artifact at all.
            let emitted = false;
            await handleToolResultStreaming(
              outcome.name,
              outcome.result,
              async (results, artifactInfo) => {
                emitted = true;
                if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
                await artifactGuard.emitArtifact(results, { toolsUsed, ...artifactInfo });
              },
              declaredArtifactType(options.tools, outcome.name)
            );
            const resultStr = stripUnstreamedToolResult(outcome.name, outcome.result.toString(), emitted);
            recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, resultStr, true);
            this.pushToolMessages(
              messages,
              { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
              resultStr
            );
          } else {
            if (outcome.error instanceof PermissionDeniedError) throw outcome.error;
            const errorMessage = outcome.error instanceof Error ? outcome.error.message : 'Unknown error';
            // The tool layer leaves the failure log to the adapter: warn for expected refusals, error otherwise.
            this.logger[toolFailureLogLevel(outcome.error)]('[Tool Execution] Tool failed', {
              toolName: outcome.name,
              error: errorMessage,
            });
            const observation = stripToolArtifactMarkup(
              `Error processing ${outcome.name} tool: ${errorMessage}`,
              ARTIFACT_REMOVED_PLACEHOLDER
            );
            recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, observation, false);
            this.pushToolMessages(
              messages,
              { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
              observation
            );
          }
        }

        attachPreToolText(messages, roundMessagesStart, streamedRoundText);

        const requestedToolNames = func.flatMap(tool => (tool.name ? [tool.name] : []));
        if (shouldEndTurnAfterTools(requestedToolNames, options.tools, streamedRoundText)) {
          this.logger.info('[Tool Execution] Ending turn: answer already streamed, only end-of-turn tools ran', {
            model,
            toolsExecuted: requestedToolNames,
          });
          await (artifactGuard?.callback ?? callback)([], {
            toolsUsed,
            ...usageSoFar(inputTokens, streamCacheReads(), outputTokens),
            stopReason: 'tool_use',
          });
          if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
          return;
        }

        // Keep tools available for all tool types to enable chaining
        // The MAX_TOOL_CALLS limit prevents infinite loops.
        // Carry this turn's tokens forward so the terminal recursive call
        // emits the full multi-turn billable total to cb.
        await this.complete(
          model,
          messages,
          {
            ...options,
            _internal: {
              ...options._internal,
              toolCallCount: toolCallCount + 1,
              accumInputTokens: accumInputTokens + inputTokens,
              accumOutputTokens: accumOutputTokens + outputTokens,
              accumCacheReadTokens: accumCacheReadTokens + streamCacheReads(),
              accumTurnUsage: usageSoFar(inputTokens, streamCacheReads(), outputTokens).turnUsage,
              artifactGuard,
            },
          },
          artifactGuard?.callback ?? callback,
          toolsUsed
        );

        if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
      } else {
        // New behavior: just pass tool calls through callback, don't execute.
        // Terminal leaf - emit accumulated total plus this turn's tokens.
        this.logger.debug(`[Tool Execution] executeTools=false, passing tool calls to callback`);
        await callback([null], {
          ...usageSoFar(inputTokens, streamCacheReads(), outputTokens),
          toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        });
      }
    }
  }

  private formatMessages(
    messages: IMessage[],
    model: string,
    options: Partial<ICompletionOptions>
  ): OpenAI.ChatCompletionMessageParam[] {
    // Convert B4M standard format (tool_use/tool_result) to OpenAI format (tool_calls/role:tool)
    return convertMessagesToOpenAIFormat(
      shouldOmitIdentityReminder(options)
        ? messages
        : appendIdentityReminderToMessages(
            messages,
            buildIdentityReminder(options.modelIdentityId ?? model, options.modelDisplayName)
          )
    ) as OpenAI.ChatCompletionMessageParam[];
  }

  formatTools(tools: ICompletionOptionTools[] = []) {
    return tools.map(tool => ({
      type: 'function' as const,
      function: tool.toolSchema,
    }));
  }

  pushToolMessages(messages: IMessage[], tool: IChoiceEndToolUse['tool'], result: string, _thinkingBlocks?: unknown[]) {
    messages.push({
      content: null,
      role: 'assistant',
      tool_calls: [
        {
          id: tool.id,
          type: 'function',
          function: {
            name: tool.name,
            arguments: tool.parameters,
          },
        },
      ],
    } as unknown as IMessage);

    messages.push({
      role: 'tool',
      content: JSON.stringify({ result }),
      tool_call_id: tool.id,
    } as unknown as IMessage);
  }

  /**
   * Check if the current model supports thinking/reasoning
   * Uses the model's can_think property from model info
   */
  async modelSupportsThinking(model: string): Promise<boolean> {
    const modelInfo = await this.getModelInfo();
    const currentModelInfo = modelInfo.find(m => m.id === model);
    return currentModelInfo?.can_think === true;
  }
}
