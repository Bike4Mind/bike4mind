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
  type TurnUsage,
} from '@bike4mind/common';
import { stripToolDependentMessages } from './toolPairingUtils';
import {
  HiddenReasoningOnlyEmptyError,
  OutputBudgetExhaustedError,
  StreamEndedWithoutFinishError,
} from './llmEmptyTurnErrors';
import { splitCacheInclusiveInput } from './cacheInclusiveUsage';
import OpenAI from 'openai';
import { providerFetchOptions } from './providerDispatcher';
import type { ChatCompletionCreateParams, CompletionUsage } from 'openai/resources';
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

type ToolCall = { id: string; name: string; parameters: string };
type ToolRoundResult = { tool: ToolCall; result: string };

function completionUsage(
  prior: TurnUsage[] | undefined,
  priorReasoning: number | undefined,
  usage: CompletionUsage | null | undefined
): CompletionInfo {
  let turnUsage = prior;
  if (usage) {
    const details:
      | (NonNullable<CompletionUsage['prompt_tokens_details']> & {
          multimodal_tokens?: { image?: unknown };
        })
      | undefined = usage.prompt_tokens_details ?? undefined;
    const input = splitCacheInclusiveInput(usage.prompt_tokens, details?.cached_tokens ?? 0);
    const image = details?.multimodal_tokens?.image;
    // The provider's image count is part of the prompt total. Charge the cached subset once.
    const imageInputTokens =
      typeof image === 'number' && Number.isSafeInteger(image) ? Math.min(image, input.inputTokens) : 0;
    turnUsage = [
      ...(prior ?? []),
      { ...input, outputTokens: usage.completion_tokens, ...(imageInputTokens > 0 ? { imageInputTokens } : {}) },
    ];
  }
  if (!turnUsage?.length) return {};
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 };
  for (const turn of turnUsage) {
    totals.inputTokens += turn.inputTokens;
    totals.outputTokens += turn.outputTokens;
    totals.cacheReadInputTokens += turn.cacheReadInputTokens ?? 0;
  }
  return {
    ...totals,
    turnUsage,
    ...reasoningTokensField(addReasoningTokens(priorReasoning, reasoningTokensFromUsage(usage ?? undefined))),
  };
}

/** SubQ's window, from docs.subq.ai/using-the-api/models ("4M tokens"), in the binary sense its 384K Snap window uses. */
export const SUBQ_CONTEXT_WINDOW = 4_194_304;

/** Standard USD rates, excluding SubQ's introductory promotion. Reasoning bills as output.
 * @see https://subq.ai/pricing
 * @see https://docs.subq.ai/using-the-api/models/
 */
const SUBQ_PRICING = {
  [SUBQ_CONTEXT_WINDOW]: {
    input: 0.1 / 1_000_000,
    output: 0.5 / 1_000_000,
    cache_read: 0.01 / 1_000_000,
    image_input: 0.2 / 1_000_000,
  },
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
        if (/(^|\n)data: ?\[DONE\]\r?\n\r?\n/.test(text)) probe.sawDone = true;
        // Keep enough for a full sentinel and its SSE delimiters across chunk boundaries.
        tail = text.slice(-24);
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
      const image = part as { type?: string; image_url?: { url?: unknown } } | null;
      const url = image?.image_url?.url;
      if (image?.type === 'image_url' && (typeof url !== 'string' || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(url))) {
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
 *    with reasoning) and `tool_choice` takes only auto/none; see subqParams.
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
        releaseDate: '2026-12-21',
        description:
          'SubQ Savant 1.5 (early access). Reads up to 4M tokens in one request and always reasons before it answers, with low, high or max effort. Vision input, tools and structured outputs.',
      },
      {
        ...shared,
        id: ChatModels.SUBQ_SAVANT_1_4,
        name: 'SubQ Savant 1.4',
        releaseDate: '2026-12-02',
        description:
          'SubQ Savant 1.4 (preview), the long-context model: up to 4M tokens in one request, and it always reasons before it answers. Vision input, tools and structured outputs.',
      },
    ];
  }

  /** The Models API describes the effective key, so deployment-wide discovery cannot answer this. */
  async getAvailableModelInfo(timeout: number): Promise<ModelInfo[]> {
    try {
      const { data } = await this._api.models.list({ timeout, maxRetries: 0 });
      const available = new Set(data.map(model => model.id));
      return (await this.getModelInfo()).filter(model => available.has(model.id));
    } catch (error) {
      // The provider's error body may have credential details. The listing only needs its status.
      const status = error instanceof OpenAI.APIError ? error.status : undefined;
      throw new Error(`SubQ model listing failed${status ? ` (HTTP ${status})` : ''}`);
    }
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

    const priorTurns = options._internal?.accumTurnUsage;
    const priorReasoningTokens = options._internal?.accumReasoningTokens;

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
    options = { ...options, tools: normalizedTools };

    const useStreaming = Boolean(options.stream);

    const parameters: ChatCompletionCreateParams = {
      model,
      messages: this.formatMessages(messages, model, options),
    };

    const promptCacheKey = subqPromptCacheKey(options.cacheStrategy?.promptCacheKey);
    Object.assign(parameters, {
      // The adapter uses one choice and sends only the sampling fields Savant accepts.
      ...subqSamplingParams({
        topP: options.topP,
        presencePenalty: options.presencePenalty,
        frequencyPenalty: options.frequencyPenalty,
      }),
      ...subqReasoningParams(model, { thinking: options.thinking, reasoningEffort: options.reasoningEffort }),
      stop: subqStopSequences(options.stop),
      stream: useStreaming,
      // SubQ recommends larger budgets, but a caller's context or credit ceiling still applies.
      max_tokens: options.maxTokens,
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
    if (!(response instanceof Stream)) {
      const info = completionUsage(priorTurns, priorReasoningTokens, response.usage);
      if (options.abortSignal?.aborted) {
        await reportUsageOnAbort(options.abortSignal, callback, info.turnUsage ? info : undefined);
      }
      const choice = response.choices?.[0];
      const message = choice?.message;
      const finish = choice?.finish_reason;
      const rawReasoning = (message as { reasoning?: unknown } | undefined)?.reasoning;
      const reasoning = isSubqEncryptedReasoning(rawReasoning) ? rawReasoning : undefined;
      const calls =
        !retrySignal && finish === 'tool_calls'
          ? (message?.tool_calls?.flatMap(call =>
              call.type === 'function'
                ? [{ id: call.id, name: call.function.name, parameters: call.function.arguments || '{}' }]
                : []
            ) ?? [])
          : [];
      if (calls.length) {
        await this.dispatchToolRound({
          model,
          messages,
          options,
          callback,
          toolsUsed,
          calls,
          reasoning,
          assistantText: message?.content ?? '',
          textAlreadyStreamed: false,
          info,
        });
        return;
      }

      if (!message?.content || finish === 'tool_calls') {
        if (info.turnUsage) await callback([], info);
        this.throwEmptyTurn(model, finish, Boolean(reasoning));
      }

      const cacheStats = cacheStrategy?.enableCaching
        ? this.extractCacheStats(response.usage, model, false)
        : undefined;
      const stopReason = normalizeOpenAIFinishReason(finish);
      await callback([message.content], {
        ...info,
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        cacheStats,
        ...(nativeFormat ? { responseFormatMode: 'native' as const } : {}),
        ...(stopReason ? { stopReason } : {}),
      });
      retrySignal?.throwIfAborted();
      return;
    }

    const functionCalls = new Map<number, Partial<ToolCall>>();
    let usage: CompletionUsage | undefined;
    let info = completionUsage(priorTurns, priorReasoningTokens, usage);
    let finish: string | undefined;
    let streamedText = '';
    let reasoning: string | undefined;

    for await (const chunk of response) {
      if (chunk.usage) {
        // Each usage object is a snapshot of this request, even if the gateway repeats it.
        usage = chunk.usage;
        info = completionUsage(priorTurns, priorReasoningTokens, usage);
      }
      const choice = chunk.choices[0];
      if (choice?.finish_reason) finish = choice.finish_reason;
      const delta = choice?.delta;
      const rawReasoning = (delta as { reasoning?: unknown } | undefined)?.reasoning;
      if (isSubqEncryptedReasoning(rawReasoning)) reasoning = rawReasoning;
      for (const tool of delta?.tool_calls ?? []) {
        const call = functionCalls.get(tool.index) ?? {};
        call.id ??= tool.id;
        call.name ??= tool.function?.name;
        call.parameters = (call.parameters ?? '') + (tool.function?.arguments ?? '');
        functionCalls.set(tool.index, call);
      }

      const text = delta?.content;
      if (text) streamedText += text;
      const stopReason = normalizeOpenAIFinishReason(finish);
      await callback(text ? [text] : [], {
        ...info,
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        ...(stopReason ? { stopReason } : {}),
      });
    }

    options.abortSignal?.throwIfAborted();
    if (!doneProbe.sawDone) throw new StreamEndedWithoutFinishError('SubQ', model);

    if (finish === 'tool_calls') {
      const calls = [...functionCalls.entries()]
        .sort(([left], [right]) => left - right)
        .flatMap(([, call]) =>
          call.id && call.name ? [{ id: call.id, name: call.name, parameters: call.parameters || '{}' }] : []
        );
      if (calls.length === 0 || calls.length !== functionCalls.size) {
        throw new Error(`SubQ returned incomplete tool calls for ${model}.`);
      }
      await this.dispatchToolRound({
        model,
        messages,
        options,
        callback,
        toolsUsed,
        calls,
        reasoning,
        assistantText: streamedText,
        textAlreadyStreamed: true,
        info,
      });
      return;
    }

    if (!streamedText) this.throwEmptyTurn(model, finish, Boolean(reasoning));
    if (finish === undefined) throw new StreamEndedWithoutFinishError('SubQ', model);
    const cacheStats = cacheStrategy?.enableCaching ? this.extractCacheStats(usage, model, true) : undefined;
    if (cacheStats || nativeFormat) {
      await callback([], {
        ...info,
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        cacheStats,
        ...(nativeFormat ? { responseFormatMode: 'native' as const } : {}),
      });
    }
  }

  private throwEmptyTurn(model: string, finish: string | undefined, sawReasoning: boolean): never {
    if (finish === 'length') throw new OutputBudgetExhaustedError('SubQ', model);
    if (finish === undefined) throw new StreamEndedWithoutFinishError('SubQ', model);
    if (sawReasoning && finish !== 'tool_calls') {
      throw new HiddenReasoningOnlyEmptyError('SubQ', model, `SubQ returned only reasoning for ${model}.`);
    }
    throw new Error(`SubQ returned no content for ${model} (finish_reason: ${finish}).`);
  }

  private extractCacheStats(
    usage: CompletionUsage | undefined,
    model: string,
    streaming: boolean
  ): CacheUsageStats | undefined {
    const cacheStats = getCachingAdapter(ModelBackend.SubQ).extractCacheStats({ usage }, model);
    if (cacheStats) logCacheStats(this.logger, cacheStats, { streaming });
    return cacheStats;
  }

  private async dispatchToolRound(round: Parameters<SubqBackend['runToolRound']>[0]): Promise<void> {
    const { options, calls, toolsUsed, callback, info } = round;
    for (const { id, name, parameters } of calls) toolsUsed.push({ id, name, arguments: parameters });
    if (options.executeTools === false) {
      await callback([null], { ...info, toolsUsed, stopReason: 'tool_use' });
      return;
    }
    if (!options.tools?.length) {
      if (info.turnUsage) await callback([], info);
      throw new Error(`SubQ returned tool calls with tools disabled for ${round.model}.`);
    }
    if (!round.textAlreadyStreamed && info.turnUsage) await callback([], info);
    await this.runToolRound(round);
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
    calls: ToolCall[];
    reasoning: string | undefined;
    assistantText: string;
    textAlreadyStreamed: boolean;
    info: CompletionInfo;
  }): Promise<void> {
    const { model, messages, options, callback, toolsUsed, calls, reasoning, assistantText, info } = round;
    const internal = options._internal;

    type ResolvedTool = ToolCall & {
      index: number;
      parsedParams: Record<string, unknown>;
      toolFn: (params: Record<string, unknown>) => Promise<{ toString(): string }>;
    };
    const resolvedTools: ResolvedTool[] = [];
    const roundResults: ToolRoundResult[] = [];
    for (const [index, call] of calls.entries()) {
      const toolFn = options.tools?.find(t => t.toolSchema.name === call.name)?.toolFn;
      if (!toolFn) {
        const result = 'Error: This tool is unavailable.';
        recordToolResult(toolsUsed, call, result, false);
        roundResults[index] = { tool: call, result };
        continue;
      }
      try {
        const parsedParams: unknown = JSON.parse(call.parameters);
        if (!parsedParams || typeof parsedParams !== 'object' || Array.isArray(parsedParams)) {
          throw new Error('Expected a JSON object');
        }
        resolvedTools.push({ ...call, index, parsedParams: parsedParams as Record<string, unknown>, toolFn });
      } catch {
        this.logger.warn(`Invalid JSON arguments for ${call.name}`);
        const entry = toolsUsed.find(tool => tool.id === call.id);
        if (entry) entry.arguments = '{}';
        const result = 'Error: Tool arguments must be a JSON object.';
        recordToolResult(toolsUsed, call, result, false);
        roundResults[index] = { tool: { ...call, parameters: '{}' }, result };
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
        roundResults[tool.index] = { tool, result: resultStr };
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
        roundResults[tool.index] = { tool, result: observation };
      }
    }
    options.abortSignal?.throwIfAborted();

    const requestedToolNames = calls.map(call => call.name);
    if (shouldEndTurnAfterTools(requestedToolNames, options.tools, assistantText)) {
      this.logger.info('[Tool Execution] Ending turn: only end-of-turn tools ran', {
        model,
        toolsExecuted: requestedToolNames,
      });
      // Streamed text already reached the client; non-streamed text rides on the terminal frame.
      await (artifactGuard?.callback ?? callback)(round.textAlreadyStreamed ? [] : [assistantText], {
        toolsUsed,
        ...info,
        stopReason: 'tool_use',
      });
      if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
      return;
    }

    const replayMessages = [...messages];
    this.pushToolRound(replayMessages, roundResults, reasoning, assistantText);
    await this.complete(
      model,
      replayMessages,
      {
        ...options,
        _internal: {
          ...internal,
          toolCallCount: (internal?.toolCallCount ?? 0) + 1,
          accumTurnUsage: info.turnUsage,
          accumReasoningTokens: info.reasoningTokens,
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
