import { getAbortAwareRetrySignal, reportUsageOnAbort, retryAbortAware } from './abortAwareRetry';
import {
  ARTIFACT_REMOVED_PLACEHOLDER,
  ChatModels,
  createThinkMarkerEscaper,
  escapeThinkMarkers,
  IMessage,
  ModelBackend,
  PermissionDeniedError,
  stripToolArtifactMarkup,
  type CacheUsageStats,
  type ModelInfo,
  type OffPeakPricing,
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
  getLatestToolCallIdOpenAI,
  replaceLastToolResultObservationOpenAI,
} from './backend';
import { getCachingAdapter, logCacheStats } from './caching/adapters';
import { deepseekReasoningParams, deepseekSamplingParams, deepseekStopSequences } from './deepseekParams';
import { convertMessagesToOpenAIFormat } from './messageFormatConverter';
import {
  appendIdentityReminderToMessages,
  buildIdentityReminder,
  shouldOmitIdentityReminder,
} from './identityReminder';
import { injectJsonSchemaInstruction, isBestEffortJsonSchema } from './responseFormatHelpers';
import { normalizeOpenAIFinishReason } from './stopReason';

type ToolRoundResult = { tool: IChoiceEndToolUse['tool']; result: string };

/**
 * Off-peak rates are half the peak rates, and peak is 01:00-04:00 and 06:00-10:00 UTC on weekdays.
 * Chinese public holidays are off-peak all day, which this does not model, so they bill at peak.
 * @see https://api-docs.deepseek.com/quick_start/pricing
 */
export const DEEPSEEK_OFF_PEAK: OffPeakPricing = {
  multiplier: 0.5,
  peakWindows: [
    { days: [1, 2, 3, 4, 5], start: '01:00', end: '04:00' },
    { days: [1, 2, 3, 4, 5], start: '06:00', end: '10:00' },
  ],
};

/**
 * DeepSeek's models, served from their own OpenAI-compatible endpoint.
 *
 * Structurally this is kimiBackend's twin - same OpenAI SDK against a different
 * baseURL, same recursive tool loop, same multi-turn token accumulators - and the
 * three OpenAI-compatible backends must stay in sync on that machinery. What
 * genuinely differs here:
 *
 * 1. The base URL carries NO `/v1` segment; the SDK appends the path itself.
 * 2. Thinking is on by default on both ids and its sampling restrictions are
 *    SILENT no-ops rather than 400s; see deepseekParams.
 * 3. The prior turn's `reasoning_content` has to be replayed on the assistant
 *    tool-call message whenever the request carries `tools`, which is the
 *    opposite of the usual provider rule. See pushToolMessages.
 *
 * @see https://api-docs.deepseek.com/api/create-chat-completion
 */
export class DeepSeekBackend implements ICompletionBackend {
  readonly supportsSingleAttempt = true;
  private _baseUrl = 'https://api.deepseek.com';
  private _api: OpenAI;
  private logger: Logger;
  public currentModel: string = '';

  constructor(apiKey: string, logger?: Logger) {
    if (!apiKey) {
      throw new Error('DeepSeek API key is required');
    }
    this._api = new OpenAI({ apiKey, baseURL: this._baseUrl, fetchOptions: providerFetchOptions() });
    this.logger = logger ?? new Logger();
  }

  /**
   * Seed listing. Post-registry this is the fallback tier, not the source of
   * truth: the catalog overlays context window, limits, lifecycle and price on
   * top of these rows. DeepSeek's own GET /models returns id/object/owned_by and
   * nothing else, so everything below has to live here.
   *
   * Prices are the peak rates; DEEPSEEK_OFF_PEAK discounts them outside peak hours.
   */
  async getModelInfo(): Promise<ModelInfo[]> {
    return [
      {
        id: ChatModels.DEEPSEEK_FLASH,
        type: 'text' as const,
        name: 'DeepSeek Flash',
        backend: ModelBackend.DeepSeek,
        contextWindow: 1000000,
        max_tokens: 393216,
        can_stream: true,
        pricing: {
          // $0.30 / 1M in on a cache miss, $0.006 / 1M on a hit, $1.20 / 1M out.
          1000000: { input: 0.3 / 1000000, output: 1.2 / 1000000, cache_read: 0.006 / 1000000 },
        },
        offPeak: DEEPSEEK_OFF_PEAK,
        can_think: true,
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        releaseDate: '2026-08-13',
        description:
          "DeepSeek's V4.1-Flash. 1M context with native vision, tool use, and selectable reasoning effort (low/high/max). Always reasons unless thinking is turned off.",
      },
      {
        id: ChatModels.DEEPSEEK_V4_PRO,
        type: 'text' as const,
        name: 'DeepSeek V4 Pro',
        backend: ModelBackend.DeepSeek,
        contextWindow: 1000000,
        max_tokens: 393216,
        can_stream: true,
        pricing: {
          // $1.32 / 1M in on a cache miss, $0.044 / 1M on a hit, $3.96 / 1M out.
          1000000: { input: 1.32 / 1000000, output: 3.96 / 1000000, cache_read: 0.044 / 1000000 },
        },
        offPeak: DEEPSEEK_OFF_PEAK,
        can_think: true,
        // Text only: the multimodal work landed on the Flash line, and the vision
        // aliases route there rather than here.
        supportsVision: false,
        supportsTools: true,
        supportsImageVariation: false,
        releaseDate: '2026-08-13',
        description:
          "DeepSeek's V4-Pro, the heavier reasoning tier of the V4 line. 1M context, tool use, selectable reasoning effort; no vision.",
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

    // Multi-turn token accumulators. Each DeepSeek call (every recursive tool
    // round-trip) is billed independently, so we add each turn's usage and emit
    // the running total - consumers assign rather than add, so the terminal turn
    // has to carry the whole session.
    const accumInputTokens = options._internal?.accumInputTokens ?? 0;
    const accumOutputTokens = options._internal?.accumOutputTokens ?? 0;
    const accumCacheReadTokens = options._internal?.accumCacheReadTokens ?? 0;
    const accumTurnUsage = options._internal?.accumTurnUsage;

    const maxToolCalls = options._internal?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    if (toolCallCount >= maxToolCalls && options.tools?.length) {
      this.logger.warn(`Max tool calls limit (${maxToolCalls}) reached. Disabling tools to prevent infinite loops.`);
      await this.complete(
        model,
        // Tools are going away, so the prompts that order the model to use one have to go with them.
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

    // `n` is absent from DeepSeek's schema, so a multi-choice request cannot be
    // served at all and streaming is not what makes it impossible. Ignored loudly
    // rather than degraded: turning streaming off as well would cost the caller
    // the live response and still return the one choice.
    if ((options.n ?? 1) > 1) {
      this.logger.warn(`DeepSeek has no 'n' parameter; ignoring the request for ${options.n} choices.`);
    }
    const useStreaming = Boolean(options.stream);

    const reasoning = { thinking: options.thinking, reasoningEffort: options.reasoningEffort };

    // DeepSeek's strict `json_schema` form is beta-path-only, so a schema request
    // is served the same way xaiBackend serves it: `json_object` plus the schema
    // as a system instruction, reported as 'best-effort' so callers post-validate.
    // Sending json_object alone would never show the model the contract, and
    // leaving responseFormatMode unset invents a third state - intentClassifier
    // gates its stricter retry on 'best-effort' and would give up on the first
    // shape violation instead.
    const messagesWithFormat = injectJsonSchemaInstruction(messages, options.responseFormat);
    const bestEffortFormat = isBestEffortJsonSchema(options.responseFormat);

    const parameters: ChatCompletionCreateParams = {
      model,
      messages: this.formatMessages(messagesWithFormat, model, options),
    };

    Object.assign(parameters, {
      ...deepseekSamplingParams(
        model,
        {
          temperature: options.temperature,
          topP: options.topP,
          presencePenalty: options.presencePenalty,
          frequencyPenalty: options.frequencyPenalty,
        },
        reasoning
      ),
      ...deepseekReasoningParams(model, reasoning),
      stop: deepseekStopSequences(options.stop),
      stream: useStreaming,
      max_tokens: options.maxTokens,
      // Without include_usage a streamed turn reports NO usage at all and settles
      // at zero; with it, `usage` is null on every chunk but the last.
      ...(useStreaming && { stream_options: { include_usage: true } }),
    });

    if (options.tools?.length) {
      parameters.tools = this.formatTools(options.tools);
      if (options.tool_choice !== undefined) {
        parameters.tool_choice = options.tool_choice as ChatCompletionCreateParams['tool_choice'];
      }
    }

    if (options.responseFormat?.type === 'json_schema') {
      // Cast: OpenAI's typed response_format is on a newer params shape than the
      // one TS resolves here, same as openaiBackend.
      (parameters as unknown as Record<string, unknown>).response_format = { type: 'json_object' };
    } else if (options.responseFormat?.type === 'text') {
      (parameters as unknown as Record<string, unknown>).response_format = { type: 'text' };
    }

    // NO GATE on reasoning capture, deliberately. Deriving this from "did we send a
    // reasoning parameter" drops reasoning on the common path: both ids reason by
    // default and deepseekReasoningParams sends nothing when no explicit effort or
    // toggle was set, which is the default. Any reasoning_content DeepSeek returns
    // was billed as output tokens, so discarding it would charge the user for text
    // they never see.

    // DeepSeek's context caching is automatic with no parameter or header to set;
    // the adapter exists to read the cache counters back out.
    const cacheStrategy = options.cacheStrategy;

    // A turn carries the send time of its request and the time its usage arrived; it bills at peak if either
    // falls in a DEEPSEEK_OFF_PEAK peak window. The OpenAI SDK's own retries run inside one create(), so
    // outside abort-aware retries startedAt can be the first attempt's send time, which errs toward peak.
    // Tools run before a round is appended, so the append time would be late.
    let requestStartedAt = Date.now();
    let usageArrivedAt: number | undefined;
    const appendTurn = (prior: CompletionInfo['turnUsage'], prompt: number, cached: number, output: number) =>
      appendCacheInclusiveTurn(prior, prompt, cached, output, {
        startedAt: requestStartedAt,
        finishedAt: usageArrivedAt ?? Date.now(),
      });

    const create = async () => {
      requestStartedAt = Date.now();
      const created = await this._api.chat.completions.create(parameters, {
        signal: options.abortSignal,
        ...(retrySignal ? { maxRetries: 0 } : {}),
      });
      usageArrivedAt = created instanceof Stream ? undefined : Date.now();
      return created;
    };
    const response = retrySignal
      ? await retryAbortAware(create, retrySignal, {
          ...(options.retryMode === 'single-attempt' ? { maxAttempts: 1 } : {}),
        })
      : await create();
    let inputTokens = 0;
    let outputTokens = 0;

    if (!(response instanceof Stream)) {
      if (retrySignal?.aborted) {
        const usage = response.usage;
        let usageOnAbort: CompletionInfo | undefined;
        if (usage) {
          const turnUsage = appendTurn(
            undefined,
            usage.prompt_tokens,
            cachedTokensFromUsage(usage as unknown as Record<string, unknown>),
            usage.completion_tokens
          );
          const { startedAt, finishedAt, ...totals } = turnUsage[0];
          usageOnAbort = { ...totals, turnUsage };
        }
        await reportUsageOnAbort(retrySignal, callback, usageOnAbort);
      }
      const streamedText: string[] = [];
      // The empty guard keys on prose produced, not on streamedText: the monologue
      // is wrapped into streamedText too, so a guard keyed there cannot tell a
      // budget-exhausted reasoning turn from an answered one.
      let sawProse = false;
      let sawReasoning = false;

      if (!response.choices || response.choices.length === 0) {
        throw new Error('No choices returned from the DeepSeek API');
      }

      const turnCacheReadTokens = cachedTokensFromUsage(
        response.usage as unknown as Record<string, unknown> | undefined
      );

      for (const c of response.choices) {
        if (!c.message) continue;

        // Read here but NOT returned early: a reasoning turn that also calls a
        // tool populates both, and handling reasoning first would hand back the
        // monologue as the whole answer and never run the tool. Both DeepSeek ids
        // reason by default, so that is the normal agentic turn, not an edge case.
        const reasoningContent = (c.message as { reasoning_content?: string }).reasoning_content;
        if (reasoningContent) sawReasoning = true;

        if (!retrySignal && c.message.tool_calls && c.message.tool_calls.length > 0) {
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

          if (options.executeTools !== false) {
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

            const parallelEnabled = options.parallelToolExecution !== false;

            type ToolPayload = { id: string; name: string; parameters: string; result: { toString(): string } };

            this.logger.debug('[Tool Execution] Executing tools (DeepSeek non-streaming)', {
              mode: parallelEnabled && resolvedTools.length > 1 ? 'parallel' : 'sequential',
              toolNames: resolvedTools.map(t => t.name),
            });

            const batchOutcomes = await executeToolsBatch<ToolPayload>(
              resolvedTools.map(({ id, name, parameters: toolParams, parsedParams, toolFn }) => async () => {
                const result = await toolFn(parsedParams);
                return { id, name, parameters: toolParams, result };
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

            const inheritedArtifactGuard = options._internal?.artifactGuard;
            let artifactGuard = inheritedArtifactGuard;

            const roundResults: ToolRoundResult[] = [];
            for (const outcome of outcomes) {
              if (outcome.ok) {
                // For tools that return artifacts (like recharts), stream the result directly -
                // DeepSeek never echoes the tool result verbatim once it is stripped below, so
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
                roundResults.push({
                  tool: { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
                  result: resultStr,
                });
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
                roundResults.push({
                  tool: { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
                  result: observation,
                });
              }
            }
            this.pushToolRound(messages, roundResults, reasoningContent);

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
              await (artifactGuard?.callback ?? callback)(
                [reasoningContent ? `<think>${escapeThinkMarkers(reasoningContent)}</think>${roundText}` : roundText],
                {
                  toolsUsed,
                  ...splitCacheInclusiveInput(
                    accumInputTokens + (response.usage?.prompt_tokens || 0),
                    accumCacheReadTokens + turnCacheReadTokens
                  ),
                  outputTokens: accumOutputTokens + (response.usage?.completion_tokens || 0),
                  turnUsage: appendTurn(
                    accumTurnUsage,
                    response.usage?.prompt_tokens || 0,
                    turnCacheReadTokens,
                    response.usage?.completion_tokens || 0
                  ),
                  stopReason: 'tool_use',
                }
              );
              if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
              return;
            }

            await this.complete(
              model,
              messages,
              {
                ...options,
                _internal: {
                  ...options._internal,
                  toolCallCount: toolCallCount + 1,
                  accumInputTokens: accumInputTokens + (response.usage?.prompt_tokens || 0),
                  accumOutputTokens: accumOutputTokens + (response.usage?.completion_tokens || 0),
                  accumCacheReadTokens: accumCacheReadTokens + turnCacheReadTokens,
                  accumTurnUsage: appendTurn(
                    accumTurnUsage,
                    response.usage?.prompt_tokens || 0,
                    turnCacheReadTokens,
                    response.usage?.completion_tokens || 0
                  ),
                  artifactGuard,
                },
              },
              artifactGuard?.callback ?? callback,
              toolsUsed
            );

            if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
            return;
          } else {
            this.logger.debug(`[Tool Execution] executeTools=false, passing tool calls to callback`);
            await callback([null], {
              ...splitCacheInclusiveInput(
                accumInputTokens + (response.usage?.prompt_tokens || 0),
                accumCacheReadTokens + turnCacheReadTokens
              ),
              outputTokens: accumOutputTokens + (response.usage?.completion_tokens || 0),
              turnUsage: appendTurn(
                accumTurnUsage,
                response.usage?.prompt_tokens || 0,
                turnCacheReadTokens,
                response.usage?.completion_tokens || 0
              ),
              toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
            });
            return;
          }
        } else {
          const prose = c.message.content || '';
          if (prose) sawProse = true;
          streamedText[c.index] = reasoningContent
            ? `<think>${escapeThinkMarkers(reasoningContent)}</think>${prose}`
            : prose;
        }
      }

      // A turn that produced neither prose nor a tool call is a failure, not an
      // empty answer, and the most likely cause is a reasoning model that spent
      // its whole max_tokens budget thinking. Without this the user gets a silent
      // blank reply.
      if (!sawProse && toolsUsed.length === 0) {
        const finish = response.choices[0]?.finish_reason;
        if (finish === 'length') throw new OutputBudgetExhaustedError('DeepSeek', model);
        // Not the capped round (tools stripped at maxToolCalls), whose empty is deterministic.
        if (sawReasoning && finish !== undefined && toolCallCount < maxToolCalls) {
          throw new HiddenReasoningOnlyEmptyError(
            'DeepSeek',
            model,
            `DeepSeek returned only reasoning for ${model}, with no displayed text and no tool call (finish_reason: ${finish}).`
          );
        }
        throw new Error(`DeepSeek returned no content for ${model} (finish_reason: ${finish ?? 'unknown'}).`);
      }

      let cacheStats: CacheUsageStats | undefined;
      if (cacheStrategy?.enableCaching && response.usage) {
        const adapter = getCachingAdapter(ModelBackend.DeepSeek);
        cacheStats = adapter.extractCacheStats(response as unknown as Record<string, unknown>, model);
        if (cacheStats) logCacheStats(this.logger, cacheStats, { streaming: false });
      }

      const finishReason = normalizeOpenAIFinishReason(response.choices[0]?.finish_reason);
      const totalCacheReadTokens = accumCacheReadTokens + turnCacheReadTokens;
      await callback(streamedText, {
        ...splitCacheInclusiveInput(accumInputTokens + (response.usage?.prompt_tokens || 0), totalCacheReadTokens),
        outputTokens: accumOutputTokens + (response.usage?.completion_tokens || 0),
        turnUsage: appendTurn(
          accumTurnUsage,
          response.usage?.prompt_tokens || 0,
          turnCacheReadTokens,
          response.usage?.completion_tokens || 0
        ),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        cacheStats,
        ...(bestEffortFormat ? { responseFormatMode: 'best-effort' as const } : {}),
        ...(finishReason ? { stopReason: finishReason } : {}),
      });
      retrySignal?.throwIfAborted();
      return;
    }

    const func: { name?: string; id?: string; parameters?: string }[] = [];
    let isInThinkingBlock = false;
    const reasoningEscaper = createThinkMarkerEscaper();
    let streamedReasoning = '';
    let cachedTokensFromStream = 0;
    let streamFinishReason: string | undefined;
    // Prose, not streamedText: the monologue is wrapped into streamedText as well,
    // so only content deltas count as an answer.
    let sawProse = false;
    // Answer text only (not reasoning), for shouldEndTurnAfterTools.
    let streamedRoundText = '';

    for await (const chunk of response) {
      const streamedText: string[] = [];
      if (chunk.usage) {
        usageArrivedAt = Date.now();
        inputTokens = Math.max(inputTokens, chunk.usage?.prompt_tokens || 0);
        outputTokens += chunk.usage?.completion_tokens || 0;
        const chunkCached = cachedTokensFromUsage(chunk.usage as unknown as Record<string, unknown>);
        if (chunkCached > 0) cachedTokensFromStream = chunkCached;
      }

      chunk?.choices.forEach((c: ChatCompletionChunk.Choice) => {
        if (c.finish_reason) {
          streamFinishReason = c.finish_reason;
        }

        const deltaReasoning = (c.delta as { reasoning_content?: string }).reasoning_content;

        // Ungated, for the same reason as the non-streaming path: reasoning
        // arrives by default on both ids and is billed either way.
        if (deltaReasoning) {
          streamedReasoning += deltaReasoning;
          const escapedReasoning = reasoningEscaper.push(deltaReasoning);
          if (!isInThinkingBlock) {
            isInThinkingBlock = true;
            streamedText[c.index] = '<think>' + escapedReasoning;
          } else {
            streamedText[c.index] = escapedReasoning;
          }
          // Falls through when the SAME delta also carries prose: DeepSeek can end
          // the monologue and start the answer in one chunk, and returning here
          // dropped that first prose token. Returning is still right without
          // prose, or the tool-call branch below would overwrite the monologue.
          if (!c.delta.content) return;
        }

        if (isInThinkingBlock && c.delta.content) {
          isInThinkingBlock = false;
          sawProse = true;
          streamedRoundText += c.delta.content;
          streamedText[c.index] =
            (streamedText[c.index] ?? '') + reasoningEscaper.flush() + '</think>' + c.delta.content;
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

        if (c.delta.content) sawProse = true;
        streamedRoundText += c.delta.content || '';
        streamedText[c.index] = c.delta.content || '';
      });

      const normalizedFinishReason = normalizeOpenAIFinishReason(streamFinishReason);
      await callback(streamedText, {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        ...(normalizedFinishReason ? { stopReason: normalizedFinishReason } : {}),
      });
    }

    // Close a <think> block left open because the stream ended on reasoning with no
    // following prose - a reasoning-to-tool turn, which is the normal shape here.
    // Without this the tag stays open and the monologue bleeds into the answer
    // after the tool recursion.
    if (isInThinkingBlock) {
      await callback([reasoningEscaper.flush() + '</think>'], {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
      });
      isInThinkingBlock = false;
    }

    // Empty-stream guard, mirroring the non-streaming path: a turn that emitted no
    // prose and has no tool call to make produced nothing usable. Without this the
    // stream returns silently with zero callbacks and the chat hangs.
    if (!sawProse && func.length === 0 && toolsUsed.length === 0) {
      if (streamFinishReason === 'length') throw new OutputBudgetExhaustedError('DeepSeek', model);
      // An aborted stream also ends with no finish reason; that is a stop, not a dropped stream to retry.
      if (streamFinishReason === undefined && !options.abortSignal?.aborted) {
        throw new StreamEndedWithoutFinishError('DeepSeek', model);
      }
      // A finished turn only (an aborted one has no finish reason), and not the capped round (tools
      // stripped at maxToolCalls), whose empty is deterministic.
      if (streamedReasoning && streamFinishReason !== undefined && toolCallCount < maxToolCalls) {
        throw new HiddenReasoningOnlyEmptyError(
          'DeepSeek',
          model,
          `DeepSeek returned only reasoning for ${model}, with no displayed text and no tool call (finish_reason: ${streamFinishReason}).`
        );
      }
      throw new Error(`DeepSeek returned no content for ${model} (finish_reason: ${streamFinishReason ?? 'unknown'}).`);
    }

    let cacheStats: CacheUsageStats | undefined;
    if (cacheStrategy?.enableCaching && inputTokens > 0) {
      const adapter = getCachingAdapter(ModelBackend.DeepSeek);
      cacheStats = adapter.extractCacheStats(
        {
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            prompt_cache_hit_tokens: cachedTokensFromStream,
          },
        },
        model
      );
      if (cacheStats) logCacheStats(this.logger, cacheStats, { streaming: true });
    }

    // Streaming is the default, so without this frame neither DeepSeek cache
    // telemetry nor responseFormatMode ever reaches the caller: every per-chunk
    // callback above fires before the terminal usage chunk is read, and the
    // non-streaming path's single callback (which does carry both) is not the one
    // users hit. Empty text because consumers append text and ASSIGN counts. A
    // turn that goes on to call a tool is not terminal - the recursion emits its
    // own totals.
    if ((cacheStats || bestEffortFormat) && func.length === 0) {
      const terminalFinishReason = normalizeOpenAIFinishReason(streamFinishReason);
      await callback([''], {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        ...(cacheStats ? { cacheStats } : {}),
        ...(bestEffortFormat ? { responseFormatMode: 'best-effort' as const } : {}),
        ...(terminalFinishReason ? { stopReason: terminalFinishReason } : {}),
      });
    }

    if (func.length > 0) {
      for await (const tool of func) {
        const { name, parameters: toolParams, id } = tool;
        if (name) {
          toolsUsed.push({ name, arguments: toolParams || '{}', id });
        }
      }

      if (options.executeTools !== false) {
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
          const toolParams = tool.parameters || '{}';
          const toolFn = options.tools?.find(t => t.toolSchema.name === name)?.toolFn;
          if (!toolFn) continue;
          try {
            const parsedParams = JSON.parse(toolParams);
            resolvedTools.push({ id, name, parameters: toolParams, parsedParams, toolFn });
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

        const parallelEnabled = options.parallelToolExecution !== false;

        type ToolPayloadStream = { id: string; name: string; parameters: string; result: { toString(): string } };

        this.logger.debug('[Tool Execution] Executing tools (DeepSeek streaming)', {
          mode: parallelEnabled && resolvedTools.length > 1 ? 'parallel' : 'sequential',
          toolNames: resolvedTools.map(t => t.name),
        });

        const batchOutcomesStream = await executeToolsBatch<ToolPayloadStream>(
          resolvedTools.map(({ id, name, parameters: toolParams, parsedParams, toolFn }) => async () => {
            const result = await toolFn(parsedParams);
            return { id, name, parameters: toolParams, result };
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

        const roundResults: ToolRoundResult[] = [];
        for (const outcome of outcomes) {
          if (outcome.ok) {
            // For tools that return artifacts (like recharts), stream the result directly -
            // DeepSeek never echoes the tool result verbatim once it is stripped below, so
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
            roundResults.push({
              tool: { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
              result: resultStr,
            });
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
            roundResults.push({
              tool: { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
              result: observation,
            });
          }
        }
        this.pushToolRound(messages, roundResults, streamedReasoning || undefined, streamedRoundText);

        const requestedToolNames = func.flatMap(tool => (tool.name ? [tool.name] : []));
        if (shouldEndTurnAfterTools(requestedToolNames, options.tools, streamedRoundText)) {
          this.logger.info('[Tool Execution] Ending turn: answer already streamed, only end-of-turn tools ran', {
            model,
            toolsExecuted: requestedToolNames,
          });
          await (artifactGuard?.callback ?? callback)([], {
            toolsUsed,
            ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
            outputTokens: accumOutputTokens + outputTokens,
            turnUsage: appendTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
            ...(cacheStats ? { cacheStats } : {}),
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
              ...options._internal,
              toolCallCount: toolCallCount + 1,
              accumInputTokens: accumInputTokens + inputTokens,
              accumOutputTokens: accumOutputTokens + outputTokens,
              accumCacheReadTokens: accumCacheReadTokens + cachedTokensFromStream,
              accumTurnUsage: appendTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
              artifactGuard,
            },
          },
          artifactGuard?.callback ?? callback,
          toolsUsed
        );

        if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
      } else {
        this.logger.debug(`[Tool Execution] executeTools=false, passing tool calls to callback`);
        await callback([null], {
          ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
          outputTokens: accumOutputTokens + outputTokens,
          turnUsage: appendTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
          toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
          ...(cacheStats ? { cacheStats } : {}),
        });
      }
    }
  }

  private formatMessages(
    messages: IMessage[],
    model: string,
    options: Partial<ICompletionOptions>
  ): OpenAI.ChatCompletionMessageParam[] {
    return convertMessagesToOpenAIFormat(
      shouldOmitIdentityReminder(options)
        ? messages
        : appendIdentityReminderToMessages(
            messages,
            buildIdentityReminder(options.modelIdentityId ?? model, options.modelDisplayName)
          ),
      { preserveReasoningContent: true }
    ) as OpenAI.ChatCompletionMessageParam[];
  }

  formatTools(tools: ICompletionOptionTools[] = []) {
    return tools.map(tool => ({
      type: 'function' as const,
      function: tool.toolSchema,
    }));
  }

  /**
   * `thinkingBlocks` carries the turn's `reasoning_content` as a single string
   * entry. DeepSeek inverts the usual rule: when a request carries `tools`, the
   * prior turn's monologue MUST be replayed on the assistant tool-call message or
   * reasoning continuity breaks across the loop. formatMessages opts into the
   * converter's `preserveReasoningContent` for exactly this path; every other
   * target strips it, because this array is shared with the fallback hop.
   */
  pushToolMessages(messages: IMessage[], tool: IChoiceEndToolUse['tool'], result: string, thinkingBlocks?: unknown[]) {
    const reasoningContent = typeof thinkingBlocks?.[0] === 'string' ? thinkingBlocks[0] : undefined;
    this.pushToolRound(messages, [{ tool, result }], reasoningContent);
  }

  /**
   * Replays one round as a single assistant message carrying every parallel
   * `tool_calls` entry plus the round's `reasoning_content`, then one `tool`
   * message per result. Splitting a parallel round into one assistant message
   * per call leaves every message after the first without `reasoning_content`,
   * which DeepSeek's thinking mode rejects with a 400.
   */
  private pushToolRound(
    messages: IMessage[],
    round: ToolRoundResult[],
    reasoningContent: string | undefined,
    assistantText?: string
  ) {
    if (round.length === 0) return;

    messages.push({
      content: replayableText(assistantText) ?? null,
      role: 'assistant',
      ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
      tool_calls: round.map(({ tool }) => ({
        id: tool.id,
        type: 'function',
        function: {
          name: tool.name,
          arguments: tool.parameters,
        },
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

  replaceLastToolResultObservation(messages: IMessage[], toolCallId: string, newObservation: string): void {
    replaceLastToolResultObservationOpenAI(messages, toolCallId, newObservation);
  }

  getLatestToolCallId(messages: IMessage[], toolName: string): string | undefined {
    return getLatestToolCallIdOpenAI(messages, toolName);
  }
}
