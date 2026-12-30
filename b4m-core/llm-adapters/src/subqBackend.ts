import { createHash } from 'node:crypto';
import { getAbortAwareRetrySignal, reportUsageOnAbort, retryAbortAware } from './abortAwareRetry';
import {
  ARTIFACT_REMOVED_PLACEHOLDER,
  ChatModels,
  IMessage,
  ModelBackend,
  PermissionDeniedError,
  stripToolArtifactMarkup,
  type CacheUsageStats,
  type ModelInfo,
} from '@bike4mind/common';
import { stripToolDependentMessages } from './toolPairingUtils';
import {
  HiddenReasoningOnlyEmptyError,
  OutputBudgetExhaustedError,
  StreamEndedWithoutFinishError,
} from './llmEmptyTurnErrors';
import { appendCacheInclusiveTurn, cachedTokensFromUsage, splitCacheInclusiveInput } from './cacheInclusiveUsage';
import OpenAI from 'openai';
import { providerFetchOptions } from './providerDispatcher';
import { ChatCompletionChunk, ChatCompletionCreateParams } from 'openai/resources';
import { Stream } from 'openai/streaming';
import { Logger } from '@bike4mind/observability';
import { executeToolsBatch, shouldEndTurnAfterTools, toolFailureLogLevel } from './executeToolsBatch';
import { replayableText } from './replayPreToolText';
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
import {
  isSubqEncryptedReasoning,
  subqMaxTokens,
  subqReasoningParams,
  subqSamplingParams,
  subqStopSequences,
  subqToolChoice,
} from './subqParams';
import { convertMessagesToOpenAIFormat } from './messageFormatConverter';
import {
  appendIdentityReminderToMessages,
  buildIdentityReminder,
  shouldOmitIdentityReminder,
} from './identityReminder';
import { normalizeOpenAIFinishReason } from './stopReason';
import { addReasoningTokens, reasoningTokensField, reasoningTokensFromUsage } from './reasoningTokens';

type ToolRoundResult = { tool: IChoiceEndToolUse['tool']; result: string };

/** SubQ's window, from docs.subq.ai/using-the-api/models ("4M tokens"), in the binary sense its 384K Snap window uses. */
export const SUBQ_CONTEXT_WINDOW = 4_194_304;

/** List prices, docs.subq.ai/using-the-api/models. Reasoning bills as output. */
const SUBQ_PRICING = {
  [SUBQ_CONTEXT_WINDOW]: { input: 0.05 / 1_000_000, output: 0.25 / 1_000_000, cache_read: 0.005 / 1_000_000 },
};

/**
 * Wraps fetch so a streamed response reports whether its SSE body carried `data: [DONE]`. The SDK
 * consumes the sentinel silently, and SubQ documents a stream that closes without it as failed:
 * a stream that fails after the first chunk just closes, with no error event.
 */
function doneProbingFetch(probe: { sawDone: boolean }): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    const isEventStream = (response.headers.get('content-type') ?? '').includes('text/event-stream');
    if (!response.body || !isEventStream) return response;
    const decoder = new TextDecoder();
    let tail = '';
    const watcher = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const text = tail + decoder.decode(chunk, { stream: true });
        if (/(^|\n)data: ?\[DONE\]/.test(text)) probe.sawDone = true;
        // Enough to catch a sentinel split across two chunks.
        tail = text.slice(-16);
        controller.enqueue(chunk);
      },
    });
    return new Response(response.body.pipeThrough(watcher), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/**
 * SubQ's cache affinity key, from B4M's session id. Hashed so no internal identifier leaves the
 * platform; any stable string works, since SubQ only compares keys.
 */
export function subqPromptCacheKey(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  return createHash('sha256').update(`b4m-session:${sessionId}`).digest('hex').slice(0, 40);
}

/**
 * SubQ rejects an http(s) image URL with a 400 (it takes base64 data URIs only), which would fail
 * the whole turn. The chat path already inlines every attachment (utils.ts); a remote URL that still
 * arrives, e.g. from an API caller, is replaced with a note rather than fetched server-side.
 */
function inlineOnlyImages(messages: IMessage[], logger: Logger): IMessage[] {
  let dropped = 0;
  const result = messages.map(message => {
    if (!Array.isArray(message.content)) return message;
    let changed = false;
    const content = (message.content as unknown[]).map(part => {
      const url = (part as { type?: string; image_url?: { url?: unknown } })?.image_url?.url;
      if ((part as { type?: string }).type === 'image_url' && typeof url === 'string' && /^https?:/i.test(url)) {
        changed = true;
        dropped += 1;
        return { type: 'text', text: '[An image link was omitted: this model accepts uploaded images only.]' };
      }
      return part;
    });
    return changed ? ({ ...message, content } as IMessage) : message;
  });
  if (dropped > 0) logger.warn('[SubQ] Dropped remote image URLs; SubQ takes inline base64 images only', { dropped });
  return result;
}

/**
 * SubQ Savant, served from api.subq.ai's OpenAI-compatible Chat Completions endpoint.
 *
 * Structurally kimiBackend's twin (same SDK against another baseURL, same recursive tool loop, same
 * multi-turn accumulators), and the two must stay in sync on that machinery. What differs:
 *
 * 1. Reasoning comes back ENCRYPTED on `message.reasoning` (one `delta.reasoning` chunk when
 *    streaming), an opaque `rt1.` string. It is never displayed, parsed or wrapped in `<think>`: it
 *    is kept only to be replayed unchanged as `reasoning` on the assistant message of a tool round,
 *    which is how the model picks its earlier reasoning back up.
 * 2. Temperature is fixed at 1, reasoning cannot be turned off, the budget is `max_tokens` (shared
 *    with reasoning, never below 16,000) and `tool_choice` takes only auto/none; see subqParams.
 * 3. A stream that closes without `data: [DONE]` has failed, so the stream is watched for it.
 *
 * Retries on 429 (honoring Retry-After), 5xx and 529 come from the OpenAI SDK's own policy. SubQ
 * allows 40 concurrent requests per org, shared across Savant models; nothing here limits that.
 * @see https://docs.subq.ai/endpoints/chat-completions-api/
 */
export class SubqBackend implements ICompletionBackend {
  readonly supportsSingleAttempt = true;
  private _baseUrl = 'https://api.subq.ai/v1';
  private _api: OpenAI;
  private logger: Logger;
  public currentModel: string = '';

  constructor(apiKey: string, logger?: Logger) {
    if (!apiKey) {
      throw new Error('SubQ API key is required');
    }
    this._api = new OpenAI({ apiKey, baseURL: this._baseUrl, fetchOptions: providerFetchOptions() });
    this.logger = logger ?? new Logger();
  }

  /**
   * Seed listing: the catalog overlays limits, lifecycle and price, and discovery keeps presence
   * current. `/v1/models` publishes no context window, so the documented 4M lives here.
   */
  async getModelInfo(): Promise<ModelInfo[]> {
    const shared = {
      type: 'text' as const,
      backend: ModelBackend.SubQ,
      contextWindow: SUBQ_CONTEXT_WINDOW,
      // Output and reasoning share this budget and SubQ publishes no separate output cap; this is
      // the ceiling B4M may request, not a vendor limit.
      max_tokens: 131072,
      can_stream: true,
      pricing: SUBQ_PRICING,
      can_think: true,
      supportsVision: true,
      supportsTools: true,
      supportsImageVariation: false,
    };
    return [
      {
        ...shared,
        id: ChatModels.SUBQ_SAVANT_1_5,
        name: 'SubQ Savant 1.5',
        releaseDate: '2026-11-01',
        description:
          'SubQ Savant 1.5 (early access). Reads up to 4M tokens in one request and always reasons before it answers, with low, high or max effort. Vision input, tools and structured outputs.',
      },
      {
        ...shared,
        id: ChatModels.SUBQ_SAVANT_1_4,
        name: 'SubQ Savant 1.4',
        releaseDate: '2026-10-01',
        description:
          'SubQ Savant 1.4 (preview), the long-context model: up to 4M tokens in one request, and it always reasons before it answers. Vision input, tools and structured outputs.',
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
    const retrySignal = getAbortAwareRetrySignal(options, this.supportsSingleAttempt);
    this.currentModel = model;

    const toolCallCount = options._internal?.toolCallCount ?? 0;

    // Multi-turn token accumulators: each SubQ call (every tool round-trip) is billed on its own,
    // and consumers assign rather than add, so the terminal turn carries the whole chain.
    const accumInputTokens = options._internal?.accumInputTokens ?? 0;
    const accumOutputTokens = options._internal?.accumOutputTokens ?? 0;
    const accumCacheReadTokens = options._internal?.accumCacheReadTokens ?? 0;
    const accumTurnUsage = options._internal?.accumTurnUsage;
    const accumReasoningTokens = options._internal?.accumReasoningTokens;

    const maxToolCalls = options._internal?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    if (toolCallCount >= maxToolCalls && options.tools?.length) {
      this.logger.warn(`⚠️ Max tool calls limit (${maxToolCalls}) reached. Disabling tools to prevent infinite loops.`);
      await this.complete(
        model,
        stripToolDependentMessages(messages),
        { ...options, tools: undefined, _internal: options._internal },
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

    const useStreaming = Boolean(options.stream);

    const parameters: ChatCompletionCreateParams = {
      model,
      messages: this.formatMessages(messages, model, options),
    };

    const promptCacheKey = subqPromptCacheKey(options.cacheStrategy?.promptCacheKey);
    Object.assign(parameters, {
      // Never temperature, logprobs, logit_bias, n, web_search_options or functions: each is a 400.
      ...subqSamplingParams({
        topP: options.topP,
        presencePenalty: options.presencePenalty,
        frequencyPenalty: options.frequencyPenalty,
      }),
      ...subqReasoningParams(model, { thinking: options.thinking, reasoningEffort: options.reasoningEffort }),
      stop: subqStopSequences(options.stop),
      stream: useStreaming,
      // `max_tokens`, not `max_completion_tokens`, and never below SubQ's recommended 16,000.
      max_tokens: subqMaxTokens(options.maxTokens),
      ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
      ...(useStreaming && { stream_options: { include_usage: true } }),
    });

    if (options.tools?.length) {
      parameters.tools = this.formatTools(options.tools);
      const choice = subqToolChoice(options.tool_choice);
      if (choice !== undefined) parameters.tool_choice = choice;
    }

    if (options.responseFormat?.type === 'json_schema') {
      const rf = options.responseFormat;
      (parameters as unknown as Record<string, unknown>).response_format = {
        type: 'json_schema',
        json_schema: {
          name: rf.json_schema.name,
          ...(rf.json_schema.description ? { description: rf.json_schema.description } : {}),
          schema: rf.json_schema.schema,
          ...(rf.json_schema.strict !== undefined ? { strict: rf.json_schema.strict } : { strict: true }),
        },
      };
    } else if (options.responseFormat?.type === 'text') {
      (parameters as unknown as Record<string, unknown>).response_format = { type: 'text' };
    }
    const nativeFormat = options.responseFormat?.type === 'json_schema';

    // SubQ's cache is automatic; prompt_cache_key above only raises the hit rate.
    const cacheStrategy = options.cacheStrategy;

    const doneProbe = { sawDone: false };
    const client = useStreaming ? this._api.withOptions({ fetch: doneProbingFetch(doneProbe) }) : this._api;
    const create = () =>
      client.chat.completions.create(parameters, {
        signal: options.abortSignal,
        ...(retrySignal ? { maxRetries: 0 } : {}),
      });
    const response = retrySignal
      ? await retryAbortAware(create, retrySignal, {
          ...(options.retryMode === 'single-attempt' ? { maxAttempts: 1 } : {}),
        })
      : await create();
    let inputTokens = 0;
    let outputTokens = 0;

    if (!(response instanceof Stream)) {
      const turnReasoningTokens = reasoningTokensFromUsage(response.usage);
      const totalReasoningTokens = addReasoningTokens(accumReasoningTokens, turnReasoningTokens);
      if (retrySignal?.aborted) {
        const usage = response.usage;
        const turnUsage = usage
          ? appendCacheInclusiveTurn(
              undefined,
              usage.prompt_tokens,
              cachedTokensFromUsage(usage as unknown as Record<string, unknown>),
              usage.completion_tokens
            )
          : undefined;
        await reportUsageOnAbort(retrySignal, callback, turnUsage ? { ...turnUsage[0], turnUsage } : undefined);
      }
      const streamedText: string[] = [];
      let sawProse = false;
      let sawReasoning = false;

      if (!response.choices || response.choices.length === 0) {
        throw new Error('No choices returned from the SubQ API');
      }

      const turnCacheReadTokens = cachedTokensFromUsage(response.usage as Record<string, unknown> | undefined);

      for (const c of response.choices) {
        if (!c.message) continue;

        // Encrypted, opaque, and never shown: kept only to replay on a tool round. Read but not
        // returned early, because a turn that reasons and calls a tool carries both.
        const rawReasoning = (c.message as unknown as { reasoning?: unknown }).reasoning;
        const reasoning = isSubqEncryptedReasoning(rawReasoning) ? rawReasoning : undefined;
        if (reasoning) sawReasoning = true;

        if (!retrySignal && c.message.tool_calls && c.message.tool_calls.length > 0) {
          for (const toolCall of c.message.tool_calls) {
            if (toolCall.type !== 'function') continue;
            if (toolCall.function.arguments) {
              toolsUsed.push({ name: toolCall.function.name, arguments: toolCall.function.arguments, id: toolCall.id });
            }
          }

          if (options.executeTools !== false) {
            const calls = c.message.tool_calls.flatMap(toolCall =>
              toolCall.type === 'function'
                ? [{ id: toolCall.id, name: toolCall.function.name, parameters: toolCall.function.arguments || '{}' }]
                : []
            );
            const roundUsage = {
              inputTokens: response.usage?.prompt_tokens || 0,
              outputTokens: response.usage?.completion_tokens || 0,
              cacheReadTokens: turnCacheReadTokens,
              reasoningTokens: turnReasoningTokens,
            };
            await this.runToolRound({
              model,
              messages,
              options,
              callback,
              toolsUsed,
              calls,
              reasoning,
              assistantText: c.message.content || '',
              textAlreadyStreamed: false,
              roundUsage,
            });
            return;
          } else {
            this.logger.debug(`[Tool Execution] executeTools=false, passing tool calls to callback`);
            await callback([null], {
              ...splitCacheInclusiveInput(
                accumInputTokens + (response.usage?.prompt_tokens || 0),
                accumCacheReadTokens + turnCacheReadTokens
              ),
              outputTokens: accumOutputTokens + (response.usage?.completion_tokens || 0),
              turnUsage: appendCacheInclusiveTurn(
                accumTurnUsage,
                response.usage?.prompt_tokens || 0,
                turnCacheReadTokens,
                response.usage?.completion_tokens || 0
              ),
              ...reasoningTokensField(totalReasoningTokens),
              toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
              // No `thinking`: the encrypted string never leaves this adapter. A caller-run tool loop
              // (CLI, Desktop, the completions API) would splice a bare string into message content,
              // where the server turns it into a text block the model reads as its own words. SubQ
              // accepts a tool round replayed without its reasoning; it only loses that context.
            });
            return;
          }
        } else {
          const prose = c.message.content || '';
          if (prose) sawProse = true;
          streamedText[c.index] = prose;
        }
      }

      if (!sawProse && toolsUsed.length === 0) {
        const finish = response.choices[0]?.finish_reason;
        // Reasoning and answer share max_tokens: a 200 with content null and finish 'length' means
        // the budget ran out before the answer began. Billed, nothing visible.
        if (finish === 'length') throw new OutputBudgetExhaustedError('SubQ', model);
        if (sawReasoning && finish !== undefined && toolCallCount < maxToolCalls) {
          throw new HiddenReasoningOnlyEmptyError(
            'SubQ',
            model,
            `SubQ returned only reasoning for ${model}, with no displayed text and no tool call (finish_reason: ${finish}).`
          );
        }
        throw new Error(`SubQ returned no content for ${model} (finish_reason: ${finish ?? 'unknown'}).`);
      }

      let cacheStats: CacheUsageStats | undefined;
      if (cacheStrategy?.enableCaching && response.usage) {
        cacheStats = getCachingAdapter(ModelBackend.SubQ).extractCacheStats(
          response as unknown as Record<string, unknown>,
          model
        );
        if (cacheStats) logCacheStats(this.logger, cacheStats, { streaming: false });
      }

      const finishReason = normalizeOpenAIFinishReason(response.choices[0]?.finish_reason);
      await callback(streamedText, {
        ...splitCacheInclusiveInput(
          accumInputTokens + (response.usage?.prompt_tokens || 0),
          accumCacheReadTokens + turnCacheReadTokens
        ),
        outputTokens: accumOutputTokens + (response.usage?.completion_tokens || 0),
        turnUsage: appendCacheInclusiveTurn(
          accumTurnUsage,
          response.usage?.prompt_tokens || 0,
          turnCacheReadTokens,
          response.usage?.completion_tokens || 0
        ),
        ...reasoningTokensField(totalReasoningTokens),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        cacheStats,
        ...(nativeFormat ? { responseFormatMode: 'native' as const } : {}),
        ...(finishReason ? { stopReason: finishReason } : {}),
      });
      retrySignal?.throwIfAborted();
      return;
    }

    const func: { name?: string; id?: string; parameters?: string }[] = [];
    let cachedTokensFromStream = 0;
    let turnReasoningTokens: number | undefined;
    let streamFinishReason: string | undefined;
    let sawProse = false;
    // Answer text only, for shouldEndTurnAfterTools and the replayed tool-call message.
    let streamedRoundText = '';
    // The encrypted reasoning, which arrives whole in one delta. Replayed, never emitted.
    let streamedReasoning: string | undefined;

    for await (const chunk of response) {
      const streamedText: string[] = [];
      if (chunk.usage) {
        inputTokens = Math.max(inputTokens, chunk.usage?.prompt_tokens || 0);
        outputTokens += chunk.usage?.completion_tokens || 0;
        const chunkCached = cachedTokensFromUsage(chunk.usage as unknown as Record<string, unknown>);
        if (chunkCached > 0) cachedTokensFromStream = chunkCached;
        turnReasoningTokens = reasoningTokensFromUsage(chunk.usage) ?? turnReasoningTokens;
      }

      chunk?.choices.forEach((c: ChatCompletionChunk.Choice) => {
        if (c.finish_reason) streamFinishReason = c.finish_reason;

        const deltaReasoning = (c.delta as { reasoning?: unknown }).reasoning;
        if (isSubqEncryptedReasoning(deltaReasoning)) streamedReasoning = deltaReasoning;

        c.delta.tool_calls?.map((tool: ChatCompletionChunk.Choice.Delta.ToolCall) => {
          func[tool.index] ||= {};
          func[tool.index].name ||= tool.function?.name;
          func[tool.index].id ||= tool.id;
          func[tool.index].parameters ??= '';
          func[tool.index].parameters += tool.function?.arguments || '';
        });

        if (c.delta.content) {
          sawProse = true;
          streamedRoundText += c.delta.content;
          streamedText[c.index] = c.delta.content;
        }
      });

      const normalizedFinishReason = normalizeOpenAIFinishReason(streamFinishReason);
      await callback(streamedText, {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, turnReasoningTokens)),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        ...(normalizedFinishReason ? { stopReason: normalizedFinishReason } : {}),
      });
    }

    // SubQ closes a stream that fails after the first chunk without an error event; only the
    // missing `[DONE]` says so. An aborted stream is a stop, not a failure to retry.
    if (!doneProbe.sawDone && !options.abortSignal?.aborted) {
      throw new StreamEndedWithoutFinishError('SubQ', model);
    }

    if (!sawProse && func.length === 0 && toolsUsed.length === 0) {
      if (streamFinishReason === 'length') throw new OutputBudgetExhaustedError('SubQ', model);
      if (streamFinishReason === undefined && !options.abortSignal?.aborted) {
        throw new StreamEndedWithoutFinishError('SubQ', model);
      }
      if (streamedReasoning && streamFinishReason !== undefined && toolCallCount < maxToolCalls) {
        throw new HiddenReasoningOnlyEmptyError(
          'SubQ',
          model,
          `SubQ returned only reasoning for ${model}, with no displayed text and no tool call (finish_reason: ${streamFinishReason}).`
        );
      }
      throw new Error(`SubQ returned no content for ${model} (finish_reason: ${streamFinishReason ?? 'unknown'}).`);
    }

    let cacheStats: CacheUsageStats | undefined;
    if (cacheStrategy?.enableCaching && inputTokens > 0) {
      cacheStats = getCachingAdapter(ModelBackend.SubQ).extractCacheStats(
        {
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            prompt_tokens_details: { cached_tokens: cachedTokensFromStream },
          },
        },
        model
      );
      if (cacheStats) logCacheStats(this.logger, cacheStats, { streaming: true });
    }

    if (nativeFormat && func.length === 0) {
      await callback([], {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, turnReasoningTokens)),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        responseFormatMode: 'native',
        cacheStats,
      });
    }

    if (func.length === 0) return;

    for (const tool of func) {
      if (tool.name) toolsUsed.push({ name: tool.name, arguments: tool.parameters || '{}', id: tool.id });
    }

    if (options.executeTools === false) {
      this.logger.debug(`[Tool Execution] executeTools=false, passing tool calls to callback`);
      await callback([null], {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, turnReasoningTokens)),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        // No `thinking`, for the same reason as the non-streaming path.
      });
      return;
    }

    await this.runToolRound({
      model,
      messages,
      options,
      callback,
      toolsUsed,
      calls: func.flatMap(tool =>
        tool.id && tool.name ? [{ id: tool.id, name: tool.name, parameters: tool.parameters || '{}' }] : []
      ),
      reasoning: streamedReasoning,
      assistantText: streamedRoundText,
      textAlreadyStreamed: true,
      roundUsage: {
        inputTokens,
        outputTokens,
        cacheReadTokens: cachedTokensFromStream,
        reasoningTokens: turnReasoningTokens,
      },
    });
  }

  /**
   * Runs one round of tool calls, replays it with the round's encrypted reasoning, then recurses
   * for the model's next step (or ends the turn when only end-of-turn tools ran).
   */
  private async runToolRound(round: {
    model: string;
    messages: IMessage[];
    options: Partial<ICompletionOptions>;
    callback: (text: (string | null | undefined)[], completionInfo: CompletionInfo) => Promise<void>;
    toolsUsed: Array<RecordableToolUse>;
    calls: { id: string; name: string; parameters: string }[];
    reasoning: string | undefined;
    assistantText: string;
    textAlreadyStreamed: boolean;
    roundUsage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; reasoningTokens?: number };
  }): Promise<void> {
    const { model, messages, options, callback, toolsUsed, calls, reasoning, assistantText, roundUsage } = round;
    const internal = options._internal;
    const accumInputTokens = (internal?.accumInputTokens ?? 0) + roundUsage.inputTokens;
    const accumOutputTokens = (internal?.accumOutputTokens ?? 0) + roundUsage.outputTokens;
    const accumCacheReadTokens = (internal?.accumCacheReadTokens ?? 0) + roundUsage.cacheReadTokens;
    const accumTurnUsage = appendCacheInclusiveTurn(
      internal?.accumTurnUsage,
      roundUsage.inputTokens,
      roundUsage.cacheReadTokens,
      roundUsage.outputTokens
    );
    const accumReasoningTokens = addReasoningTokens(internal?.accumReasoningTokens, roundUsage.reasoningTokens);

    type ResolvedTool = {
      id: string;
      name: string;
      parameters: string;
      parsedParams: Record<string, unknown>;
      toolFn: (params: Record<string, unknown>) => Promise<{ toString(): string }>;
    };
    const resolvedTools: ResolvedTool[] = [];
    for (const call of calls) {
      const toolFn = options.tools?.find(t => t.toolSchema.name === call.name)?.toolFn;
      if (!toolFn) continue;
      try {
        resolvedTools.push({ ...call, parsedParams: JSON.parse(call.parameters), toolFn });
      } catch {
        this.logger.warn(`JSON parse error for ${call.name} arguments`);
        const entry = toolsUsed.find(t => t.name === call.name && t.id === call.id);
        if (entry) entry.arguments = '{}';
        recordToolResult(
          toolsUsed,
          { id: call.id, name: call.name },
          'Error: Tool arguments were malformed and could not be parsed.',
          false
        );
      }
    }

    const parallelEnabled = options.parallelToolExecution !== false;
    type ToolPayload = { id: string; name: string; parameters: string; result: { toString(): string } };
    this.logger.debug('[Tool Execution] Executing tools (SubQ)', {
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

    // The single shared guard for this whole recursive chain - see createRecursiveArtifactGuard.
    // Only the level that creates it flushes it.
    const inheritedArtifactGuard = internal?.artifactGuard;
    let artifactGuard = inheritedArtifactGuard;
    const roundResults: ToolRoundResult[] = [];
    for (const [index, outcome] of batchOutcomes.entries()) {
      const tool = resolvedTools[index];
      if (outcome.ok) {
        let emitted = false;
        await handleToolResultStreaming(
          tool.name,
          outcome.result.result,
          async (results, artifactInfo) => {
            emitted = true;
            if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
            await artifactGuard.emitArtifact(results, { toolsUsed, ...artifactInfo });
          },
          declaredArtifactType(options.tools, tool.name)
        );
        const resultStr = stripUnstreamedToolResult(tool.name, outcome.result.result.toString(), emitted);
        recordToolResult(toolsUsed, { id: tool.id, name: tool.name }, resultStr, true);
        roundResults.push({ tool: { id: tool.id, name: tool.name, parameters: tool.parameters }, result: resultStr });
      } else {
        if (outcome.error instanceof PermissionDeniedError) throw outcome.error;
        const errorMessage = outcome.error instanceof Error ? outcome.error.message : 'Unknown error';
        this.logger[toolFailureLogLevel(outcome.error)]('[Tool Execution] Tool failed', {
          toolName: tool.name,
          error: errorMessage,
        });
        const observation = stripToolArtifactMarkup(
          `Error processing ${tool.name} tool: ${errorMessage}`,
          ARTIFACT_REMOVED_PLACEHOLDER
        );
        recordToolResult(toolsUsed, { id: tool.id, name: tool.name }, observation, false);
        roundResults.push({ tool: { id: tool.id, name: tool.name, parameters: tool.parameters }, result: observation });
      }
    }
    this.pushToolRound(messages, roundResults, reasoning, assistantText);

    const requestedToolNames = calls.map(call => call.name);
    if (shouldEndTurnAfterTools(requestedToolNames, options.tools, assistantText)) {
      this.logger.info('[Tool Execution] Ending turn: only end-of-turn tools ran', {
        model,
        toolsExecuted: requestedToolNames,
      });
      // Streamed text already reached the client; non-streamed text rides on the terminal frame.
      await (artifactGuard?.callback ?? callback)(round.textAlreadyStreamed ? [] : [assistantText], {
        toolsUsed,
        ...splitCacheInclusiveInput(accumInputTokens, accumCacheReadTokens),
        outputTokens: accumOutputTokens,
        turnUsage: accumTurnUsage,
        ...reasoningTokensField(accumReasoningTokens),
        stopReason: 'tool_use',
      });
      if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
      return;
    }

    await this.complete(
      model,
      messages,
      {
        ...options,
        _internal: {
          ...internal,
          toolCallCount: (internal?.toolCallCount ?? 0) + 1,
          accumInputTokens,
          accumOutputTokens,
          accumCacheReadTokens,
          accumTurnUsage,
          accumReasoningTokens,
          artifactGuard,
        },
      },
      artifactGuard?.callback ?? callback,
      toolsUsed
    );
    if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
  }

  private formatMessages(
    messages: IMessage[],
    model: string,
    options: Partial<ICompletionOptions>
  ): OpenAI.ChatCompletionMessageParam[] {
    const withIdentity = shouldOmitIdentityReminder(options)
      ? messages
      : appendIdentityReminderToMessages(
          messages,
          buildIdentityReminder(options.modelIdentityId ?? model, options.modelDisplayName)
        );
    return convertMessagesToOpenAIFormat(inlineOnlyImages(withIdentity, this.logger), {
      preserveEncryptedReasoning: true,
    }) as OpenAI.ChatCompletionMessageParam[];
  }

  formatTools(tools: ICompletionOptionTools[] = []) {
    return tools.map(tool => ({ type: 'function' as const, function: tool.toolSchema }));
  }

  /** `thinkingBlocks` carries the turn's encrypted `reasoning` as a single string entry. */
  pushToolMessages(messages: IMessage[], tool: IChoiceEndToolUse['tool'], result: string, thinkingBlocks?: unknown[]) {
    const reasoning = isSubqEncryptedReasoning(thinkingBlocks?.[0]) ? thinkingBlocks[0] : undefined;
    this.pushToolRound(messages, [{ tool, result }], reasoning);
  }

  /**
   * Replays one round as a single assistant message carrying every parallel `tool_calls` entry plus
   * the round's encrypted `reasoning`, byte for byte, then one `tool` message per result. SubQ can
   * only decrypt an unedited string, and the model loses that turn's reasoning without it.
   * formatMessages opts into the converter's `preserveEncryptedReasoning` so the field survives.
   */
  private pushToolRound(
    messages: IMessage[],
    round: ToolRoundResult[],
    reasoning: string | undefined,
    assistantText?: string
  ) {
    if (round.length === 0) return;
    messages.push({
      content: replayableText(assistantText) ?? null,
      role: 'assistant',
      ...(reasoning ? { reasoning } : {}),
      tool_calls: round.map(({ tool }) => ({
        id: tool.id,
        type: 'function',
        function: { name: tool.name, arguments: tool.parameters },
      })),
    } as unknown as IMessage);
    for (const { tool, result } of round) {
      messages.push({
        role: 'tool',
        content: JSON.stringify({ result }),
        tool_call_id: tool.id,
      } as unknown as IMessage);
    }
  }
}
