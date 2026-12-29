import { Logger } from '@bike4mind/observability';
import {
  ChatModels,
  IMessage,
  ModelBackend,
  PermissionDeniedError,
  stripToolArtifactMarkup,
  ARTIFACT_DELIVERED_PLACEHOLDER,
  ARTIFACT_REMOVED_PLACEHOLDER,
  bedrockClientConfig,
  estimateStreamedOutputTokens,
  isEmptyConversationError,
  isRetryableError,
  TOOL_SEARCH_BLOCK_TYPES,
  type ModelInfo,
  type TurnUsage,
} from '@bike4mind/common';
import { stripAllToolBlocks, stripToolDependentMessages } from '../toolPairingUtils';
import { HiddenReasoningOnlyEmptyError, isHiddenReasoningOnlyEmptyError } from '../llmEmptyTurnErrors';
import { executeToolsBatch, shouldEndTurnAfterTools, toolFailureLogLevel } from '../executeToolsBatch';
import { logToolRound, summarizeToolOutcomes } from '../toolRoundTiming';
import { recordToolResult, type RecordableToolUse } from '../recordToolResult';
import {
  ChoiceEndReason,
  type CompletionInfo,
  DEFAULT_MAX_TOOL_CALLS,
  type IChoice,
  IChoiceEndToolUse,
  ICompletionBackend,
  ICompletionOptions,
  ICompletionResponseChunk,
} from '../backend';
import type { ThinkingPace } from '../thinkingMeter';
import { getCachingAdapter } from '../caching/adapters';
import { resolveSunsetIdAtBackend } from '../resolveDeprecatedModel';
import { describePayloadShape } from './payloadShape';
import { estimatePdfTokens, isPdfBlock } from './pdfTokenEstimate';
import { handleToolResultStreaming, createRecursiveArtifactGuard, declaredArtifactType } from '../toolStreamingHelper';
import { injectJsonSchemaInstruction, isBestEffortJsonSchema } from '../responseFormatHelpers';
import { getAbortAwareRetrySignal, reportUsageOnAbort, retryAbortAware } from '../abortAwareRetry';
import {
  BedrockRuntimeClient,
  InvokeModelCommand,
  InvokeModelWithResponseStreamCommand,
} from '@aws-sdk/client-bedrock-runtime';

interface BedrockOptions {
  region: string;
  stream: boolean;
}

// Bedrock rewords context overflow per model family; Llama says "maximum context length",
// and "prompt is too long" is Anthropic's own wording.
const CONTEXT_OVERFLOW_MESSAGES = ['Input is too long', 'maximum context length', 'prompt is too long'];

// Harden Bedrock retries for transient 503 (ServiceUnavailableException) and
// throttling. The AWS SDK default is maxAttempts:3 with sub-second standard backoff -
// too shallow for brief Bedrock capacity blips.
//
// NOTE the unit difference: AWS `maxAttempts` is TOTAL attempts (initial call + retries),
// whereas the Anthropic SDK's `maxRetries` counts retries only. So maxAttempts:6 = 5
// retries, matching the Anthropic client's `maxRetries:5` in actual retry count.
// Adaptive mode adds AWS's token-bucket backoff + client-side rate limiting
// (recommended for throttle/503-prone workloads). This absorbs brief blips; sustained
// outages still need provider/model fallback (tracked separately).
const BEDROCK_RETRY_CONFIG = { maxAttempts: 6, retryMode: 'adaptive' as const };

// A failed tool-use turn rethrows through every enclosing catch. Logging each time would repeat the
// error once per recursion depth, and the outer entries would describe a request that never failed.
// The innermost catch sees the failing payload, so it logs and the rest stay quiet.
const loggedErrors = new WeakSet<Error>();
// Caps the provider message in the error title; the full message stays in the log metadata.
const MAX_LOGGED_ERROR_REASON_LENGTH = 300;

/** Must stay in sync with IMAGE_TOKEN_ESTIMATE in b4m-core/utils/src/llm/utils.ts. */
const IMAGE_TOKEN_ESTIMATE = 1600;

/** Anthropic `image`/`source` or OpenAI `image_url` block. */
function isImageBlock(value: unknown): value is { type: 'image' | 'image_url' } {
  if (typeof value !== 'object' || value === null || !('type' in value)) return false;
  if (value.type === 'image') return 'source' in value;
  return value.type === 'image_url' && 'image_url' in value;
}

/**
 * Message for a stream that produced no text and no tool call. A stall (no terminal event from an
 * adapter that signals one) carries "stream timeout" so isStreamIdleTimeoutError in
 * services/src/llm/llmErrorPredicates.ts retries it once then falls back; it must not say "without a
 * terminal event", which isTruncatedStreamError reads as a mid-stream truncation. Any other empty
 * stream is deterministic (the max-tool-calls cap) and must match neither.
 *
 * `hiddenReasoningOnly` marks a stream whose only output was a thinking block with no displayed
 * text: the model was reached, so the misrouted-profile hint does not apply. The non-stalled variant
 * is thrown as a HiddenReasoningOnlyEmptyError (retried once, then fallback) except on the capped round.
 */
export function bedrockEmptyResponseMessage(
  model: string,
  region: string,
  stalled: boolean,
  hiddenReasoningOnly = false
): string {
  if (hiddenReasoningOnly) {
    const what =
      `model "${model}" in region ${region} streamed only a thinking block with no displayed text, ` +
      `then no text and no tool call`;
    return stalled
      ? `[BaseBedrockBackend] stream timeout - ${what} and no terminal event: an EMPTY response, usually a ` +
          `Bedrock socket that stalled after the thinking block.`
      : `[BaseBedrockBackend] ${what}: an EMPTY response.`;
  }
  const profileHint =
    `If every call on this model is empty, a "global." cross-region inference profile served from a ` +
    `region that does not host it does the same - try the "us." variant, or confirm the model/profile ` +
    `is granted in ${region}.`;
  if (stalled) {
    return (
      `[BaseBedrockBackend] stream timeout - model "${model}" in region ${region} returned an EMPTY ` +
      `response (no text, no tool call) and no terminal event. Usually a stalled Bedrock socket ` +
      `before the first token. ${profileHint}`
    );
  }
  return (
    `[BaseBedrockBackend] model "${model}" returned an EMPTY response in region ${region} ` +
    `(no text, no tool call, no output tokens). ${profileHint}`
  );
}

/**
 * The subset of @smithy's NodeHttp2HandlerOptions that BEDROCK_REQUEST_HANDLER sets. Declared
 * here rather than imported: adding @smithy/node-http-handler to this package's manifest was
 * measured to re-resolve the lockfile and unify the transitive copies the repo currently carries
 * (4.8.2, 4.9.3, 4.9.4 all collapsed onto 4.9.13), which silently changes the transport version
 * other packages' AWS clients get. That is a repo-wide change with no place in this fix - not a
 * claim that pnpm cannot hold several versions at once, which it plainly does today.
 * Deliberately narrow, so `satisfies` rejects an h1 knob.
 *
 * The names are covered at runtime by base.requestTimeout.integration.test.ts, which drives a
 * REAL BedrockRuntimeClient built from this config against a stalled h2 server. If upstream
 * renames one, that test fails instead of the timeout silently disarming.
 */
type BedrockHttp2HandlerOptions = {
  requestTimeout: number;
  sessionTimeout: number;
  disableConcurrentStreams: boolean;
};

// Bound every Bedrock call so a stalled connection cannot hang forever. Without this the SDK
// arms NO timer at all (@smithy DEFAULT_REQUEST_TIMEOUT is 0, and the defaults-mode provider
// contributes only retryMode plus a connectionTimeout the h2 handler ignores), so a dead socket
// never errors, never returns, and the retry config above never engages.
//
// CRITICAL - client-bedrock-runtime builds a NodeHttp2Handler, NOT a NodeHttpHandler, so the h1
// knobs are silently DROPPED here: `socketTimeout`, `connectionTimeout` and
// `throwOnRequestTimeout` configure nothing on this client. Keep the `satisfies` below, and do
// not inline this as a bare object literal: the SDK types `requestHandler` as loosely as
// Record<string, unknown>, so any wrong key would type-check and quietly do nothing.
//
// On h2 `requestTimeout` is a per-stream INACTIVITY timeout (Http2Stream.setTimeout), not a
// total-duration cap, and it rejects with a TimeoutError. Hence it is safe for long streaming
// chat: a completion that keeps producing tokens keeps resetting it, and the handler never
// clears it once headers arrive, so it guards the response body too. The non-streaming Invoke
// path has no intermediate activity, so there it effectively bounds total generation time -
// which is what sets the value, matching the slow-model ceiling in anthropicBackend.ts.
//
// Caveat: a stall AFTER headers closes the stream gracefully, so it truncates the response
// rather than raising - bounded, but silent. Only a pre-response stall throws.
//
// TimeoutError is retryable (@smithy TRANSIENT_ERROR_CODES), so worst-case pre-response latency
// is maxAttempts x requestTimeout plus adaptive backoff. A caller needing a tighter deadline
// should pass `options.abortSignal`, which every send() below forwards.
//
// `disableConcurrentStreams` is NOT optional: supplying our own requestHandler replaces the
// SDK's default config object, which sets it. Dropping it would silently move Bedrock from an
// isolated session per request to multiplexed sessions.
export const BEDROCK_REQUEST_HANDLER = {
  requestTimeout: 120_000,
  // Above requestTimeout so the stream timer normally wins (clearer error); this is the
  // backstop for a hung TCP/TLS connect, the gap h1's connectionTimeout would have covered.
  sessionTimeout: 130_000,
  disableConcurrentStreams: true,
} satisfies BedrockHttp2HandlerOptions;

/**
 * Detect cancellation errors so they propagate past tool-error containment to
 * the outer catch (which has dedicated abort handling). Without this, aborts
 * would be converted into tool_result strings and the model would keep
 * responding to a cancelled request.
 *
 * Prefer structured fields (`name`, `code`) - the canonical signals from
 * AbortController/DOMException and Node. The message-substring fallback
 * preserves compatibility with upstream callers that wrap aborts and lose
 * `name`/`code` (mirrors `retry.ts` and `anthropicBackend.ts`). Tool errors
 * whose message happens to contain "aborted" will be misclassified by the
 * fallback - accepted risk, same as those sibling backends.
 */
function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return true;
  const code = (err as { code?: string }).code;
  if (code === 'ABORT_ERR' || code === 'ERR_ABORTED') return true;
  return err.message.includes('aborted');
}

function isRetryableBedrockError(error: unknown): boolean {
  if (!(error instanceof Error) || isAbortError(error)) return false;
  const { $metadata, $retryable } = error as Error & {
    $metadata?: { httpStatusCode?: number };
    $retryable?: { throttling?: boolean };
  };
  const status = $metadata?.httpStatusCode;
  return (
    Boolean($retryable) ||
    status === 408 ||
    status === 429 ||
    (typeof status === 'number' && status >= 500 && status < 600) ||
    [
      'ThrottlingException',
      'ModelNotReadyException',
      'ServiceUnavailableException',
      'InternalServerException',
      'TimeoutError',
    ].includes(error.name) ||
    isRetryableError(error)
  );
}

export abstract class BaseBedrockBackend implements ICompletionBackend {
  readonly supportsSingleAttempt = true;
  private _options: BedrockOptions;
  protected _bedrockRuntime: BedrockRuntimeClient;
  private _usEast1Models: string[] = [];
  public currentModel: string = '';

  constructor(options?: Partial<BedrockOptions>) {
    this._usEast1Models = [
      ChatModels.LLAMA3_INSTRUCT_8B_V1,
      ChatModels.LLAMA3_INSTRUCT_70B_V1,
      ChatModels.TITAN_TEXT_G1_EXPRESS,
      ChatModels.TITAN_TEXT_G1_LITE,
    ];

    this._options = {
      region: 'us-east-2', // Default region, will be updated per model
      stream: true,
      ...options,
    };
    this._bedrockRuntime = new BedrockRuntimeClient({
      region: this._options.region,
      ...bedrockClientConfig(),
      ...BEDROCK_RETRY_CONFIG,
      requestHandler: BEDROCK_REQUEST_HANDLER,
    });
  }

  protected getRegionForModel(model: string): string {
    return this._usEast1Models.includes(model) ? 'us-east-1' : 'us-east-2';
  }

  /**
   * Sends a non-streaming completion request. Subclasses whose Bedrock model doesn't support
   * the raw Invoke API's response format (e.g. DeepSeek, which reports no usage on Invoke and
   * must use Converse instead) override this - and invokeModelStream - to call a different
   * Bedrock command while reusing the tool-loop/pruning/accumulation logic in complete() below.
   */
  protected async invokeModel(
    input: { modelId: string; contentType: string; accept: string; body: string },
    abortSignal?: AbortSignal,
    client = this._bedrockRuntime
  ): Promise<{ body?: Uint8Array }> {
    const command = new InvokeModelCommand(input);
    return client.send(command, { abortSignal });
  }

  /** @see invokeModel */
  protected async invokeModelStream(
    input: { modelId: string; contentType: string; accept: string; body: string },
    abortSignal?: AbortSignal,
    client = this._bedrockRuntime
  ): Promise<{ body?: AsyncIterable<{ chunk?: { bytes?: Uint8Array } }> }> {
    const command = new InvokeModelWithResponseStreamCommand(input);
    return client.send(command, { abortSignal });
  }

  /**
   * The reasoning blocks the just-translated assistant turn produced, cleared as they are
   * taken. A backend whose provider signs thinking blocks overrides this so the tool loop
   * below can replay them onto the assistant turns it rebuilds; providers that sign nothing
   * keep the default. @see AnthropicBedrockBackend.takeReasoningBlocks
   */
  protected takeReasoningBlocks(): unknown[] {
    return [];
  }

  /** How to time this model's thinking when a call is cut off and the provider streams no count of it. */
  protected thinkingPace(_model: string): ThinkingPace | undefined {
    return undefined;
  }

  /**
   * Whether this adapter's `translateStreamChunk` reports `done: true` ONLY on the provider's
   * terminal event. When true, complete() treats a stream that produced output but never
   * reported done as a TRUNCATED response and throws instead of returning the partial text.
   *
   * Opt-in rather than the default because "reports done terminally" is a per-adapter contract
   * the base class cannot infer, and getting it wrong turns every healthy completion into an
   * error. Three groups exist today:
   *   - terminal-only, so they override this to true: anthropic, deepseek, llama, jurassicTwo
   *   - `done: true` on EVERY content chunk, so the check would be inert: titan, moonshot
   *     (the better fix for those is a stopReason passthrough, as moonshot.ts already does)
   *   - never report done, incl. the test doubles in this directory: left false
   *
   * A new streaming backend must opt in deliberately; silence keeps the old behaviour.
   */
  protected get signalsStreamTermination(): boolean {
    return false;
  }

  /**
   * The text that closes a reasoning block the stream ended inside, at its choice index, or
   * undefined when none is open. A stream cut mid-block never delivers the event that closes
   * the marker, so complete() asks for it once the stream loop ends. Adapters that wrap
   * reasoning across chunks override this.
   */
  protected closeOpenReasoning(): { index: number; text: string } | undefined {
    return undefined;
  }

  protected updateClientForModel(model: string): void {
    const requiredRegion = this.getRegionForModel(model);
    this._options.region = requiredRegion;
    // Always create a fresh client to avoid stale credentials in warm Lambdas
    this._bedrockRuntime = new BedrockRuntimeClient({
      region: this._options.region,
      ...bedrockClientConfig(),
      ...BEDROCK_RETRY_CONFIG,
      requestHandler: BEDROCK_REQUEST_HANDLER,
    });
  }

  protected createAbortAwareClient(model: string): BedrockRuntimeClient {
    return new BedrockRuntimeClient({
      region: this.getRegionForModel(model),
      ...bedrockClientConfig(),
      maxAttempts: 1,
      retryMode: 'standard',
      requestHandler: BEDROCK_REQUEST_HANDLER,
    });
  }

  async complete(
    requestedModel: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>,
    callback: (text: (string | null | undefined)[], completionInfo?: CompletionInfo) => Promise<void>,
    toolsUsed: Array<RecordableToolUse> = []
  ): Promise<void> {
    // Bedrock refuses a Legacy model outright, so a retired id a call site forgot to resolve fails the turn.
    const model = resolveSunsetIdAtBackend(requestedModel, 'bedrock');
    const retrySignal = getAbortAwareRetrySignal(options, this.supportsSingleAttempt);
    this.currentModel = model;
    // Update client region if needed for this specific model
    if (!retrySignal) this.updateClientForModel(model);

    // Tool chaining safeguard: Track and limit recursive tool calls
    const toolCallCount = options._internal?.toolCallCount ?? 0;
    const requestStartedAt = options._internal?.requestStartedAt ?? Date.now();
    if (options._internal?.requestStartedAt === undefined) {
      options = { ...options, _internal: { ...options._internal, requestStartedAt } };
    }
    const maxToolCalls = options._internal?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;

    // Multi-turn token accumulators. Each Bedrock InvokeModel call (every
    // recursive tool round-trip) is billed independently, so we add each
    // turn's usage and emit the running total. cliCompletions' assign-not-add
    // wrappedOnChunk means the last cb's tokens win - emitting accum+thisTurn
    // keeps the running total across recursive turns.
    const accumInputTokens = options._internal?.accumInputTokens ?? 0;
    const accumOutputTokens = options._internal?.accumOutputTokens ?? 0;
    // Cache reads/writes are billed per InvokeModel call too, so they accumulate like input/output.
    const accumCacheReadTokens = options._internal?.accumCacheReadTokens ?? 0;
    const accumCacheWriteTokens = options._internal?.accumCacheWriteTokens ?? 0;
    const accumTurnUsage = options._internal?.accumTurnUsage;

    // Check if we've exceeded the tool call limit (only when there are tools to execute)
    if (toolCallCount >= maxToolCalls && options.tools?.length) {
      Logger.globalInstance.warn(
        `⚠️ Max tool calls limit (${maxToolCalls}) reached. Disabling tools to prevent infinite loops.`
      );
      // Remove tools when limit is hit and continue, preserving _internal settings
      await this.complete(
        model,
        // Tools are going away, so the prompts that order the model to use one have to go with them.
        stripToolDependentMessages(messages),
        {
          ...options,
          tools: undefined,
          providerTools: undefined,
          // Defensive parity with the OpenAI/Anthropic backends: reset tool_choice on
          // recursion. Bedrock doesn't send request-side tool_choice, so this is a no-op
          // today, but it keeps the recursion invariant uniform across backends.
          tool_choice: 'auto',
          _internal: options._internal,
        },
        callback,
        toolsUsed
      );
      return;
    }

    // Best-effort response_format support: Bedrock doesn't have a
    // native structured-output API, so we inject the schema as a system-level
    // instruction and surface `responseFormatMode: 'best-effort'` so callers
    // know to post-validate.
    let messagesWithFormat = injectJsonSchemaInstruction(messages, options.responseFormat);
    const bestEffortFormat = isBestEffortJsonSchema(options.responseFormat);

    // A replayed history turn (utils.ts Priority 2) can carry perfectly-paired tool_use/
    // tool_result blocks from a PRIOR turn, even when THIS turn offers no tools - Bedrock talks
    // the same Anthropic Messages API as anthropicBackend.ts and rejects any tool block when
    // `tools` is absent regardless of pairing. Mirrors the same proactive strip added there;
    // the reactive count-mismatch warning below only logs, it never stripped this case either.
    if (!options.tools?.length && !options.providerTools?.length) {
      const hasToolBlocks = messagesWithFormat.some(
        m =>
          Array.isArray(m.content) &&
          m.content.some(
            (b: { type?: string }) =>
              b.type === 'tool_use' || b.type === 'tool_result' || TOOL_SEARCH_BLOCK_TYPES.has(b.type ?? '')
          )
      );
      if (hasToolBlocks) {
        Logger.globalInstance.warn(
          '[BaseBedrockBackend Pre-API #6181] Tool blocks present but no tools offered this turn. Stripping all tool blocks.'
        );
        messagesWithFormat = stripAllToolBlocks(messagesWithFormat, Logger.globalInstance);
      }
    }

    let formattedMessages = this.formatMessages(messagesWithFormat);
    let input = this.getPayload(model, formattedMessages, options);

    // Pre-flight context window check - avoids a Bedrock round-trip for payloads
    // that will certainly overflow. Uses 4 chars/token (standard rule of thumb;
    // JSON framing inflates char count slightly, making this a conservative over-estimate).
    // Note: 4 chars/token is accurate for English/Latin text. CJK, emoji, and math
    // symbols tokenize at ~1 token/char, so non-Latin payloads can under-estimate -
    // the reactive ValidationException catches below remain the safety net for those cases.
    const contextWindow = this.getModelContextWindow(model);
    if (contextWindow > 0) {
      const baseOutputTokens = this.getEffectiveMaxOutputTokens(options, model);
      // Extended thinking reserves additional tokens on top of max_tokens in the actual payload.
      const thinkingBudget = options.thinking?.budget_tokens ?? 0;
      const reservedOutputTokens = baseOutputTokens + thinkingBudget;
      const maxInputTokens = contextWindow - reservedOutputTokens;
      let estimatedInputTokens = this.estimateInputTokens(input.body);

      if (estimatedInputTokens > maxInputTokens) {
        // Graceful degradation: rather than failing the completion outright,
        // drop the oldest non-system messages and retry. This is the last-resort
        // safety net that protects EVERY Bedrock caller - including paths that bypass
        // the ChatCompletionProcess token budgeting (voice proxy, agent/sub-agent
        // calls, summarization, utility "base model" calls). The user keeps a working
        // (if context-trimmed) conversation instead of an unrecoverable error.
        Logger.globalInstance.warn(
          `[ContextOverflow] Pre-flight check failed for ${model}: ~${estimatedInputTokens} estimated input tokens > ${maxInputTokens} available (${contextWindow} context − ${reservedOutputTokens} reserved output). Pruning oldest messages.`
        );

        let prunedMessages = messagesWithFormat;
        const MAX_PRUNE_ITERATIONS = 100;
        let iterations = 0;

        while (estimatedInputTokens > maxInputTokens && iterations < MAX_PRUNE_ITERATIONS) {
          iterations++;
          // Drop a chunk sized to the byte overage so we converge quickly on long
          // conversations instead of trimming one message at a time (O(n²) payloads).
          const conversationCount = prunedMessages.filter(m => m.role !== 'system').length;
          const dropCount = Math.max(2, Math.ceil(conversationCount * (1 - maxInputTokens / estimatedInputTokens)));

          const next = this.pruneOldestConversationMessages(prunedMessages, dropCount);
          if (next.length === prunedMessages.length) {
            // Only system messages + the final user turn remain - can't prune further.
            break;
          }
          prunedMessages = next;
          formattedMessages = this.formatMessages(prunedMessages);
          input = this.getPayload(model, formattedMessages, options);
          estimatedInputTokens = this.estimateInputTokens(input.body);
        }

        if (estimatedInputTokens > maxInputTokens) {
          Logger.globalInstance.error(
            `[ContextOverflow] Unable to prune ${model} payload below the context window after ${iterations} iteration(s): ~${estimatedInputTokens} estimated input tokens still > ${maxInputTokens} available.`
          );
          throw new Error(
            `Context overflow: the conversation is too long for the current model ${model}: ~${estimatedInputTokens} estimated input tokens + ${reservedOutputTokens} reserved output tokens > ${contextWindow} context window. Please start a new quest or shorten the conversation.`
          );
        }

        Logger.globalInstance.warn(
          `[ContextOverflow] Pruned ${model} conversation to fit after ${iterations} iteration(s): ~${estimatedInputTokens} estimated input tokens ≤ ${maxInputTokens} available.`
        );
      }
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    // Last normalized stop reason a translate() reported, on either transport. Only
    // the final frame of a stream carries one, so keeping the last non-empty value is
    // what makes it available on the callbacks that follow. ChatCompletionProcess reads this to
    // flag a truncated reply ('max_tokens'); adapters that do not set it leave the
    // reply on the client's truncation heuristic instead.
    let stopReason: string | undefined;

    // This call's own usage appended to the chain's (see CompletionInfo.turnUsage). Anthropic-native
    // fields: input already excludes cache, so no split.
    const turnUsageSoFar = (): TurnUsage[] => [
      ...(accumTurnUsage ?? []),
      {
        inputTokens,
        outputTokens,
        ...(cacheReadTokens > 0 ? { cacheReadInputTokens: cacheReadTokens } : {}),
        ...(cacheWriteTokens > 0 ? { cacheCreationInputTokens: cacheWriteTokens } : {}),
      },
    ];

    const buildCompletionInfo = (): CompletionInfo => {
      const totalCacheReadTokens = accumCacheReadTokens + cacheReadTokens;
      const totalCacheWriteTokens = accumCacheWriteTokens + cacheWriteTokens;
      // Emit accum + this turn's running tokens. wrappedOnChunk's assign-not-add
      // means the last cb's tokens win; emitting accum+thisTurn at every site
      // keeps the running cross-turn total correct across recursive turns.
      const info: CompletionInfo = {
        inputTokens: accumInputTokens + inputTokens,
        outputTokens: accumOutputTokens + outputTokens,
        toolsUsed,
        // Cache counts here come from Anthropic-native fields (input_tokens EXCLUDES
        // cache), so forwarding them is billing-safe. A Bedrock model reporting cache
        // with cache-INCLUSIVE input must not forward without subtracting (see the
        // warnings in openaiBackend/geminiBackend). This is one of the two adapters
        // covered by the disjoint-fields assumption in ChatCompletionProcess.ts.
        ...(totalCacheReadTokens > 0 ? { cacheReadInputTokens: totalCacheReadTokens } : {}),
        ...(totalCacheWriteTokens > 0 ? { cacheCreationInputTokens: totalCacheWriteTokens } : {}),
        turnUsage: turnUsageSoFar(),
        ...(bestEffortFormat ? { responseFormatMode: 'best-effort' as const } : {}),
        ...(stopReason ? { stopReason } : {}),
      };

      if (options.cacheStrategy?.enableCaching && (cacheReadTokens > 0 || cacheWriteTokens > 0)) {
        const adapter = getCachingAdapter(ModelBackend.Bedrock);
        const cacheStats = adapter.extractCacheStats(
          {
            usage: {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              cache_read_input_tokens: cacheReadTokens,
              cache_creation_input_tokens: cacheWriteTokens,
            },
          },
          model
        );
        if (cacheStats) {
          info.cacheStats = cacheStats;
        }
      }

      return info;
    };

    // Pre-API diagnostic logging - count tool blocks before sending
    const toolUseCount = formattedMessages.reduce((count, msg) => {
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        return count + msg.content.filter((b: { type?: string }) => b.type === 'tool_use').length;
      }
      return count;
    }, 0);
    const toolResultCount = formattedMessages.reduce((count, msg) => {
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        return count + msg.content.filter((b: { type?: string }) => b.type === 'tool_result').length;
      }
      return count;
    }, 0);

    if (toolUseCount > 0 || toolResultCount > 0) {
      Logger.globalInstance.log(
        `[BaseBedrockBackend Pre-API #6181] Sending ${formattedMessages.length} messages with ${toolUseCount} tool_use and ${toolResultCount} tool_result blocks`
      );
      if (toolUseCount !== toolResultCount) {
        Logger.globalInstance.warn(
          `[BaseBedrockBackend Pre-API #6181] Tool block mismatch! tool_use: ${toolUseCount}, tool_result: ${toolResultCount}. This may cause API errors.`
        );
      }
    }

    const requestClient = retrySignal ? this.createAbortAwareClient(model) : this._bedrockRuntime;
    try {
      Logger.globalInstance.log(
        `[BaseBedrockBackend] Invoking model: ${model} with stream=${options.stream} in region: ${this._options.region}`
      );

      if (options.stream) {
        let response;
        const roundStart = Date.now();
        let firstChunkAt: number | null = null;
        const thinkingMeter = options._internal?.thinkingMeter;
        thinkingMeter?.callStarted({
          pace: this.thinkingPace(model),
          // The limit in the body: thinking raises it past the caller's maxTokens.
          maxOutputTokens: (JSON.parse(input.body) as { max_tokens?: number }).max_tokens,
        });
        try {
          response = await this.invokeModelStream(input, options.abortSignal, requestClient);
        } catch (err: unknown) {
          this.handleBedrockError(err);
        }
        if (!response.body) throw new Error('No response body');

        const func: { name?: string; id?: string; parameters?: string }[] = [];
        // Did this stream actually produce anything? A "global." cross-region inference profile invoked
        // from a region that does not serve it comes back as an EMPTY stream - no chunks, no error - and
        // the old code returned silently, so the chat had nothing to render and hung until the client
        // timed out (~2 min). Track real output so we can fail LOUD instead. See the guard after the loop.
        let emittedTextChars = 0;
        // A turn the server-run tool search paused (pause_turn) can hold nothing but provider blocks.
        let emittedProviderBlocks = 0;
        // This round's visible answer text (no reasoning), for shouldEndTurnAfterTools.
        let streamedRoundText = '';
        // @see signalsStreamTermination - only meaningful for adapters that opt in.
        let sawTerminalEvent = false;
        // A reasoning frame arrived, even one with no displayable text; see bedrockEmptyResponseMessage.
        let sawReasoning = false;
        const isToolArgument = (choice: IChoice) => Boolean(func[choice.index]?.name) && (choice.toolArguments ?? true);

        for await (const streamEvent of response.body) {
          firstChunkAt ??= Date.now();
          thinkingMeter?.streamOpened();
          if (streamEvent.chunk?.bytes) {
            const json = new TextDecoder().decode(streamEvent.chunk.bytes);
            const { done, chunk } = this.translateStreamChunk(model, JSON.parse(json), options);
            sawTerminalEvent ||= done;
            if (chunk?.stopReason) stopReason = chunk.stopReason;
            options._internal?.turnTelemetry?.onStreamEvent?.(
              chunk?.choices?.some(choice => choice.channel === 'reasoning')
                ? 'thinking'
                : chunk?.choices?.some(choice => choice.tool?.name)
                  ? 'tool_call'
                  : 'event'
            );

            chunk?.choices?.forEach(choice => {
              func[choice.index] ||= {};
              func[choice.index].name ||= choice.tool?.name;
              func[choice.index].id ||= choice.tool?.id;
              if (isToolArgument(choice) && choice.statusEndReason !== ChoiceEndReason.TOOL_USE) {
                func[choice.index].parameters ??= choice.chunkText || '';
                func[choice.index].parameters += choice.chunkText || '';
              }
              inputTokens = Math.max(inputTokens, choice.usage?.input_tokens || 0);
              outputTokens = Math.max(outputTokens, choice.usage?.output_tokens || 0);
              cacheReadTokens = Math.max(cacheReadTokens, choice.usage?.cache_read_input_tokens || 0);
              cacheWriteTokens = Math.max(cacheWriteTokens, choice.usage?.cache_creation_input_tokens || 0);
            });

            for (const { providerBlock } of chunk?.providerBlocks ?? []) {
              emittedProviderBlocks++;
              await callback([], { ...buildCompletionInfo(), providerBlock });
            }

            // While a tool is being streamed, only choices an adapter explicitly marked as prose are
            // forwarded; everything else is dropped as before, so adapters that never set the flag
            // behave exactly as they always did.
            const toolSeen = func.some(f => f.name);
            const textChoices = toolSeen
              ? (chunk?.choices ?? []).filter(c => c.toolArguments === false && c.chunkText)
              : (chunk?.choices ?? []);
            if (toolSeen && textChoices.length === 0) {
              continue;
            }

            const streamedText: string[] = [];
            textChoices.forEach(choice => {
              streamedText[choice.index] = choice.chunkText || '';
            });
            emittedTextChars += streamedText.reduce((n, t) => n + (t?.length ?? 0), 0);

            // Reasoning arrives on its own chunk, so the tag is frame-wide.
            const channel = chunk?.choices.find(c => c.channel)?.channel;
            if (channel === 'reasoning') sawReasoning = true;
            else streamedRoundText += streamedText.join('');

            // Send streamed text from chunk text data
            await callback(streamedText, { ...buildCompletionInfo(), ...(channel ? { channel } : {}) });
          }
        }
        const openReasoning = this.closeOpenReasoning();
        if (openReasoning) {
          const closing: string[] = [];
          closing[openReasoning.index] = openReasoning.text;
          emittedTextChars += openReasoning.text.length;
          await callback(closing, { ...buildCompletionInfo(), channel: 'reasoning' });
        }
        const modelDoneAt = Date.now();

        // FAIL LOUD on an empty completion: no text and no tool call (token counts can be phantom).
        // Aborted requests are excluded, as in the TRUNCATED guard below. A stall (no terminal event)
        // gets the retried wording; a single call cannot tell it from a misrouted profile, so a
        // persistent misroute also retries then falls back. The retry is turn-level, so a stall on a
        // later tool round re-runs the earlier rounds, as TRUNCATED does. See bedrockEmptyResponseMessage.
        if (
          emittedTextChars === 0 &&
          emittedProviderBlocks === 0 &&
          !func.some(f => f.name) &&
          !options.abortSignal?.aborted
        ) {
          const stalled = this.signalsStreamTermination && !sawTerminalEvent;
          const message = bedrockEmptyResponseMessage(model, this._options.region, stalled, sawReasoning);
          // The capped round (tools stripped at maxToolCalls) is deterministic: a retry would replay
          // every tool round and land in the same place, so it keeps the plain, non-retried error.
          if (sawReasoning && !stalled && toolCallCount < maxToolCalls) {
            throw new HiddenReasoningOnlyEmptyError('Bedrock', model, message);
          }
          throw new Error(message);
        }

        // FAIL LOUD on a TRUNCATED completion. A transport stall mid-body closes the h2 stream
        // gracefully (NGHTTP2_NO_ERROR), so the loop above just ends: the send() promise has
        // already resolved, nothing rejects, and a half-finished answer would be delivered as a
        // complete one. The guard above only catches a stream that produced NOTHING, and
        // stopReason is absent on healthy turns for most adapters, so the terminal event is the
        // only trustworthy signal that the model actually finished. @see BEDROCK_REQUEST_HANDLER
        //
        // A user Stop is EXCLUDED, and must stay excluded. In the h2 handler the abort callback
        // and the requestTimeout callback do the same two things (close the stream, then reject an
        // already-settled promise), so a cancel reaches this point looking exactly like a stall:
        // verified against the real event-stream path, where BOTH end the body iterator cleanly
        // with no throw. Without this check a routine cancel would discard the partial reply, log
        // at ERROR, and trigger the retry below - re-running a completion the user just stopped.
        //
        // Worded to include "stream timeout" on purpose: that is the substring
        // ChatCompletionProcess's isStreamIdleTimeoutError matches, which buys the existing
        // retry-once-then-fallback path. Keep the phrase if you reword this, and keep "without a
        // terminal event" in sync with isTruncatedStreamError in llmErrorPredicates.ts. Note it is NOT in
        // logToSlackClassify's skip list and does not satisfy isAbortError, so a genuine
        // truncation logs at ERROR and is alert-visible - deliberate, since a truncated answer
        // that survived a retry and a provider fallback is worth seeing.
        if (this.signalsStreamTermination && !sawTerminalEvent && !options.abortSignal?.aborted) {
          throw new Error(
            `[BaseBedrockBackend] stream timeout - model "${model}" in region ${this._options.region} ` +
              `ended after ${emittedTextChars} chars without a terminal event, so the response is ` +
              `TRUNCATED. Usually a stalled Bedrock socket cut the stream short; the partial text is ` +
              `withheld deliberately rather than returned as a finished answer.`
          );
        }

        // A Stop cut the stream before its terminal usage event, so this call reported its prompt
        // (Claude's message_start) but no output, though the provider billed what it streamed.
        // Estimated only on call 2+, for the reason given at anthropicBackend's
        // withAbortedOutputEstimate; the final callback carries it to settlement.
        if (
          this.signalsStreamTermination &&
          !sawTerminalEvent &&
          options.abortSignal?.aborted &&
          outputTokens === 0 &&
          inputTokens + cacheReadTokens + cacheWriteTokens > 0 &&
          accumTurnUsage?.length
        ) {
          const toolArgumentChars = func.reduce((n, f) => n + (f?.parameters?.length ?? 0), 0);
          outputTokens = estimateStreamedOutputTokens(emittedTextChars + toolArgumentChars, model);
          await callback([], buildCompletionInfo());
        }

        if (!func.some(f => f.name)) {
          logToolRound(Logger.globalInstance, {
            model,
            round: toolCallCount,
            msToFirstChunk: firstChunkAt === null ? null : firstChunkAt - roundStart,
            modelMs: modelDoneAt - roundStart,
            roundMs: Date.now() - roundStart,
            sinceRequestMs: Date.now() - requestStartedAt,
            stopReason: stopReason ?? null,
            tools: [],
          });
        }

        // If there is a tool being used, then
        // callback the complete function with the tool messages included
        if (func.some(f => f.name)) {
          // func is indexed by provider choice index, so any index never referenced (e.g. a tool at
          // index 2 with nothing below it) is a hole that for...of yields as undefined; filter() skips them.
          const toolCalls = func.filter(Boolean);

          // Track all tool usage first (including ID for history reconstruction, allow empty parameters)
          for (const tool of toolCalls) {
            const { id, name, parameters } = tool;
            if (name) {
              toolsUsed.push({ name, arguments: parameters || '{}', id });
            }
          }

          // Check if we should execute tools or just report them
          if (options.executeTools !== false) {
            // Resolve all executable tools from the tool calls
            type ResolvedTool = {
              id: string;
              name: string;
              parameters: string;
              parsedParams: Record<string, unknown>;
              toolFn: (params: Record<string, unknown>) => Promise<{ toString(): string }>;
            };
            const resolvedTools: ResolvedTool[] = [];
            for (const tool of toolCalls) {
              const { id, name } = tool;
              if (!id || !name) continue;
              const parameters = tool.parameters || '{}';
              const toolFn = options.tools?.find(t => t.toolSchema.name === name)?.toolFn;
              if (!toolFn) continue;
              try {
                resolvedTools.push({ id, name, parameters, parsedParams: JSON.parse(parameters), toolFn });
              } catch {
                Logger.globalInstance.warn('[BaseBedrockBackend] Tool parameter parse error, skipping tool:', name);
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

            type ToolPayload = { id: string; name: string; parameters: string; result: { toString(): string } };

            Logger.globalInstance.debug('[BaseBedrockBackend] Executing tools:', {
              mode: parallelEnabled && resolvedTools.length > 1 ? 'parallel' : 'sequential',
              tools: resolvedTools.map(t => t.name),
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

            // Taken ONCE for the whole round, not once per tool: every assistant message
            // rebuilt below stands in for the same provider turn, so they all have to replay
            // that turn's reasoning blocks. Taking inside the loop gives them to the first
            // tool only and sends the rest as a bare tool_use - the shape that makes the
            // continuation round come back empty.
            const roundReasoningBlocks = this.takeReasoningBlocks();

            // The single shared guard for this whole recursive chain - reused unchanged if an
            // earlier level already created one, so a CHAINED tool call's artifact and any text
            // buffered ahead of it stay in one true generation order. See anthropicBackend and
            // createRecursiveArtifactGuard for the same pattern.
            const inheritedArtifactGuard = options._internal?.artifactGuard;
            let artifactGuard = inheritedArtifactGuard;

            // Track artifact streaming: the model can echo the tool's own <artifact> tag back
            // in its final reply once it reads it from the tool result, and the reply parser
            // would render that echo as a second, empty card - strip it from history (below)
            // and, as a backstop, from the recursive completion's buffered text (after the
            // loop). See anthropicBackend for the same pattern.
            // Inject results in original order
            for (const outcome of outcomes) {
              if (outcome.ok) {
                let thisToolHadArtifact = false;

                // For tools that return artifacts (like recharts), stream the result directly
                await handleToolResultStreaming(
                  outcome.name,
                  outcome.result,
                  async (results, artifactInfo) => {
                    thisToolHadArtifact = true;
                    if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
                    await artifactGuard.emitArtifact(results, { ...buildCompletionInfo(), ...artifactInfo });
                  },
                  declaredArtifactType(options.tools, outcome.name)
                );

                // Strip artifact markup from every tool result, not only the ones that
                // streamed, so the model never sees markup it could echo into its reply.
                const sanitizedResult = stripToolArtifactMarkup(
                  outcome.result.toString(),
                  thisToolHadArtifact ? ARTIFACT_DELIVERED_PLACEHOLDER : ARTIFACT_REMOVED_PLACEHOLDER
                );
                recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, sanitizedResult, true);
                this.pushToolMessages(
                  messages,
                  { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
                  sanitizedResult,
                  roundReasoningBlocks
                );
              } else {
                if (outcome.error instanceof PermissionDeniedError) throw outcome.error;
                if (isAbortError(outcome.error)) throw outcome.error;
                Logger.globalInstance[toolFailureLogLevel(outcome.error)](
                  `[BaseBedrockBackend] Tool ${outcome.name} failed:`,
                  outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
                );
                const errorMessage = outcome.error instanceof Error ? outcome.error.message : 'Unknown error';
                // Strip too - matches the success path above (openaiBackend does the same for
                // its error branch) so an error message can't carry echoable artifact markup.
                const observation = stripToolArtifactMarkup(
                  `Error processing ${outcome.name} tool: ${errorMessage}`,
                  ARTIFACT_REMOVED_PLACEHOLDER
                );
                recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, observation, false);
                // Push error result so the model can continue
                this.pushToolMessages(
                  messages,
                  { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
                  observation,
                  roundReasoningBlocks
                );
              }
            }

            logToolRound(Logger.globalInstance, {
              model,
              round: toolCallCount,
              msToFirstChunk: firstChunkAt === null ? null : firstChunkAt - roundStart,
              modelMs: modelDoneAt - roundStart,
              roundMs: Date.now() - roundStart,
              sinceRequestMs: Date.now() - requestStartedAt,
              stopReason: stopReason ?? null,
              tools: summarizeToolOutcomes(outcomes),
            });

            if (
              shouldEndTurnAfterTools(
                toolCalls.map(t => t.name),
                options.tools,
                streamedRoundText
              )
            ) {
              Logger.globalInstance.info(
                '[Tool Execution] Ending turn: answer already streamed, only end-of-turn tools ran',
                { model, toolsExecuted: toolCalls.map(t => t.name) }
              );
              await (artifactGuard?.callback ?? callback)([], { ...buildCompletionInfo(), stopReason: 'tool_use' });
              if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
              return;
            }

            // Add newline separator before recursive call to ensure proper markdown rendering
            await callback(['\n\n'], buildCompletionInfo());

            // Carry this turn's tokens forward so the terminal recursive call
            // emits the full multi-turn billable total to cb.
            await this.complete(
              model,
              messages,
              {
                ...options,
                // `thinking` carries forward rather than being forced off: pushToolMessages
                // replays this turn's signed thinking blocks, and those belong on a request
                // that declares thinking the same way the round that produced them did.
                // Matches anthropicBackend, which spreads options unchanged on its recursion.
                //
                // Defensive parity with OpenAI/Anthropic; Bedrock doesn't send request-side
                // tool_choice, so this is a no-op today but keeps the recursion uniform.
                tool_choice: 'auto',
                _internal: {
                  ...options._internal,
                  toolCallCount: toolCallCount + 1,
                  accumInputTokens: accumInputTokens + inputTokens,
                  accumOutputTokens: accumOutputTokens + outputTokens,
                  accumCacheReadTokens: accumCacheReadTokens + cacheReadTokens,
                  accumCacheWriteTokens: accumCacheWriteTokens + cacheWriteTokens,
                  accumTurnUsage: turnUsageSoFar(),
                  artifactGuard,
                },
              },
              artifactGuard?.callback ?? callback,
              toolsUsed
            );

            // See anthropicBackend for why only a guard this level created is flushed.
            if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
          } else {
            // New behavior: just pass tool calls through callback, don't execute
            Logger.globalInstance.log('[BaseBedrockBackend] executeTools=false, passing tool calls to callback');
            await callback([null], buildCompletionInfo());
          }
          return; // Exit after handling tools
        }
      } else {
        let response;
        try {
          response = retrySignal
            ? await retryAbortAware(() => this.invokeModel(input, retrySignal, requestClient), retrySignal, {
                ...(options.retryMode === 'single-attempt' ? { maxAttempts: 1 } : {}),
                isRetryable: isRetryableBedrockError,
              })
            : await this.invokeModel(input, options.abortSignal, requestClient);
        } catch (err: unknown) {
          this.handleBedrockError(err);
        }
        if (!response.body) throw new Error('No response body');
        const json = new TextDecoder().decode(response.body);
        const { chunk } = this.translateChunk(model, JSON.parse(json), options);
        if (chunk?.stopReason) stopReason = chunk.stopReason;
        const providerBlocks = chunk?.providerBlocks ?? [];
        const streamedText: string[] = [];
        chunk?.choices.forEach(choice => {
          // Accumulate: a whole-message response can carry several choices at one index (prose
          // plus a tool call whose chunkText is empty), and the later one must not erase the first.
          streamedText[choice.index] = (streamedText[choice.index] ?? '') + (choice.chunkText || '');
        });

        inputTokens = chunk?.choices[0]?.usage?.input_tokens || 0;
        outputTokens = chunk?.choices[0]?.usage?.output_tokens || 0;
        cacheReadTokens = chunk?.choices[0]?.usage?.cache_read_input_tokens || 0;
        cacheWriteTokens = chunk?.choices[0]?.usage?.cache_creation_input_tokens || 0;
        if (retrySignal) {
          const hasUsage = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens > 0;
          await reportUsageOnAbort(retrySignal, callback, hasUsage ? buildCompletionInfo() : undefined);
        }

        // Provider blocks go out at their place in the text, so a caller echoing them keeps the response order.
        const emitResponseText = async (text: string[]) => {
          retrySignal?.throwIfAborted();
          if (providerBlocks.length === 0) {
            await callback(text, buildCompletionInfo());
            return;
          }
          const whole = text.join('');
          let from = 0;
          for (const { providerBlock, textOffset } of providerBlocks) {
            retrySignal?.throwIfAborted();
            if (textOffset > from) await callback([whole.slice(from, textOffset)], buildCompletionInfo());
            from = Math.max(from, textOffset);
            retrySignal?.throwIfAborted();
            await callback([], { ...buildCompletionInfo(), providerBlock });
          }
          retrySignal?.throwIfAborted();
          await callback([whole.slice(from)], buildCompletionInfo());
        };

        // Collect EVERY tool call, not just the first. A provider that emits
        // parallel calls returns one TOOL_USE choice per call, and the old
        // `.find()` silently dropped all but the first with no result message.
        const toolChoices = (chunk?.choices ?? []).filter(
          choice => choice.statusEndReason === ChoiceEndReason.TOOL_USE && (choice as IChoiceEndToolUse).tool
        ) as IChoiceEndToolUse[];

        if (toolChoices.length > 0) {
          // Track tool usage (including ID for history reconstruction, allow empty parameters)
          const recordToolCalls = () => {
            for (const { tool } of toolChoices) {
              if (tool.name) toolsUsed.push({ name: tool.name, arguments: tool.parameters || '{}', id: tool.id });
            }
          };

          // Check if we should execute tools or just report them
          if (options.executeTools !== false) {
            recordToolCalls();
            const executable = toolChoices
              .map(tc => tc.tool)
              .filter(tool => tool.id && tool.name && options.tools?.some(o => o.toolSchema.name === tool.name));

            if (executable.length > 0) {
              // One take for the whole round - see the streaming path above.
              const roundReasoningBlocks = this.takeReasoningBlocks();

              // See the streaming branch above for why the shared artifactGuard exists.
              const inheritedArtifactGuard = options._internal?.artifactGuard;
              let artifactGuard = inheritedArtifactGuard;

              // The text-only send below is never reached on this branch, so a turn's intro text
              // ("Here's the second chart:") goes out here. On a chained call `callback` is the
              // guard's buffering callback, so emitArtifact still flushes it ahead of the artifact.
              if (streamedText.some(Boolean) || providerBlocks.length > 0) await emitResponseText(streamedText);

              // Execute each resolved call and push its result, so the model sees
              // every tool it invoked on the recursive turn, then recurse once.
              for (const { id, name, parameters } of executable) {
                const toolFn = options.tools?.find(o => o.toolSchema.name === name)?.toolFn;
                if (!toolFn) continue;
                const safeParameters = parameters || '{}';
                let result: { toString(): string };
                let succeeded = true;
                try {
                  result = await toolFn(JSON.parse(safeParameters));
                } catch (err) {
                  if (err instanceof PermissionDeniedError) throw err;
                  if (isAbortError(err)) throw err;
                  Logger.globalInstance[toolFailureLogLevel(err)](
                    `[BaseBedrockBackend] Tool ${name} failed:`,
                    err instanceof Error ? err.message : String(err)
                  );
                  succeeded = false;
                  result = `Error processing ${name} tool: ${err instanceof Error ? err.message : 'Unknown error'}`;
                }

                let thisToolHadArtifact = false;

                // For tools that return artifacts (like recharts), stream the result directly
                await handleToolResultStreaming(
                  name,
                  result,
                  async (results, artifactInfo) => {
                    thisToolHadArtifact = true;
                    if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
                    await artifactGuard.emitArtifact(results, { ...buildCompletionInfo(), ...artifactInfo });
                  },
                  declaredArtifactType(options.tools, name)
                );

                // Strip artifact markup from every tool result, not only the ones that
                // streamed, so the model never sees markup it could echo into its reply.
                const sanitizedResult = stripToolArtifactMarkup(
                  result.toString(),
                  thisToolHadArtifact ? ARTIFACT_DELIVERED_PLACEHOLDER : ARTIFACT_REMOVED_PLACEHOLDER
                );
                recordToolResult(toolsUsed, { id, name }, sanitizedResult, succeeded);
                this.pushToolMessages(messages, { id, name, parameters }, sanitizedResult, roundReasoningBlocks);
              }

              if (
                shouldEndTurnAfterTools(
                  toolChoices.map(tc => tc.tool.name),
                  options.tools,
                  streamedText.join('')
                )
              ) {
                Logger.globalInstance.info(
                  '[Tool Execution] Ending turn: answer already sent, only end-of-turn tools ran',
                  { model, toolsExecuted: toolChoices.map(tc => tc.tool.name) }
                );
                await (artifactGuard?.callback ?? callback)([], { ...buildCompletionInfo(), stopReason: 'tool_use' });
                if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
                return;
              }

              // Add newline separator before recursive call to ensure proper markdown rendering
              await callback(['\n\n'], buildCompletionInfo());

              // Recursively call complete to continue the conversation.
              // Carry this turn's tokens forward so the terminal recursive call
              // emits the full multi-turn billable total to cb.
              await this.complete(
                model,
                messages,
                {
                  ...options,
                  // `thinking` carries forward, not forced off - see the streaming recursion above.
                  //
                  // Defensive parity with OpenAI/Anthropic; Bedrock doesn't send request-side
                  // tool_choice, so this is a no-op today but keeps the recursion uniform.
                  tool_choice: 'auto',
                  _internal: {
                    ...options._internal,
                    toolCallCount: toolCallCount + 1,
                    accumInputTokens: accumInputTokens + inputTokens,
                    accumOutputTokens: accumOutputTokens + outputTokens,
                    accumCacheReadTokens: accumCacheReadTokens + cacheReadTokens,
                    accumCacheWriteTokens: accumCacheWriteTokens + cacheWriteTokens,
                    accumTurnUsage: turnUsageSoFar(),
                    artifactGuard,
                  },
                },
                artifactGuard?.callback ?? callback,
                toolsUsed
              );

              // See anthropicBackend for why only a guard this level created is flushed.
              if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();

              return; // Exit after recursive call
            }
          } else {
            // New behavior: just pass tool calls through callback, don't execute
            Logger.globalInstance.log('[BaseBedrockBackend] executeTools=false, passing tool calls to callback');
            // Same as the executing branch above: the text-only send below is never reached, so
            // intro text sharing this chunk with the reported tool call goes out here.
            // Recorded after the text, as when streaming: each send carrying toolsUsed is its own tool_use frame.
            if (streamedText.some(Boolean) || providerBlocks.length > 0) await emitResponseText(streamedText);
            recordToolCalls();
            await callback([null], buildCompletionInfo());
            return; // Exit after passing tools
          }
        }

        await emitResponseText(streamedText);
        retrySignal?.throwIfAborted();
      }
    } catch (error) {
      // Log detailed error information
      if (error instanceof Error) {
        if (error.message.includes('aborted') || (retrySignal && (retrySignal.aborted || isAbortError(error)))) {
          Logger.globalInstance.log('[BaseBedrockBackend] Request aborted, skipping error logging');
          throw error;
        }
        // One entry, so the alert carries the real error. The request is described by shape only:
        // error logs reach a shared alert channel and must never include prompt text.
        if (loggedErrors.has(error)) throw error;
        loggedErrors.add(error);
        // Thrown by getPayload before any provider call: caller input, not a provider fault, and the
        // caller settles it (ChatCompletionProcess warns once), so it must not page here.
        if (isEmptyConversationError(error)) {
          Logger.globalInstance.warn(`[BaseBedrockBackend] Refused an empty conversation for ${model}`);
          throw error;
        }
        // Retried, then fallen back, by the completion loop; it logs at error only if neither answers.
        if (isHiddenReasoningOnlyEmptyError(error)) {
          Logger.globalInstance.warn(`[BaseBedrockBackend] ${error.message}`);
          throw error;
        }
        const { $fault, $metadata, $retryable } = error as Error & {
          $fault?: unknown;
          $metadata?: unknown;
          $retryable?: unknown;
        };
        // The alert shows only this title, so it carries the provider's reason (e.g. which block a
        // ValidationException rejected). Bedrock describes the request's structure here, not its text.
        const reason =
          error.message && error.message !== error.name
            ? `${error.name}: ${error.message.slice(0, MAX_LOGGED_ERROR_REASON_LENGTH)}`
            : error.name;
        Logger.globalInstance.error(`[BaseBedrockBackend] Error invoking model ${model}: ${reason}`, {
          name: error.name,
          message: error.message,
          stack: error.stack,
          $fault,
          $metadata,
          $retryable,
          request: {
            modelId: input.modelId,
            contentType: input.contentType,
            ...describePayloadShape(input.body),
          },
        });
      }

      throw error;
    } finally {
      if (retrySignal) requestClient.destroy();
    }
  }

  /**
   * Format the messages to be sent to the Bedrock runtime.
   * Since different LLM handles has there own structure of messages.
   *
   * @param messages The messages to format
   */
  abstract formatMessages(message: IMessage[]): IMessage[];

  /**
   * Get the payload to send to the Bedrock runtime.
   *
   * @param model AI Model being used
   * @params messages The messages to send to the model
   */
  abstract getPayload(
    model: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>
  ): {
    modelId: string;
    contentType: string;
    accept: string;
    body: string;
  };

  /**
   * Translate a stream chunk from the Bedrock runtime to a completion response chunk.
   * which will be used as a callback from the completion function.
   *
   * @param model AI Model being used.
   * @param chunk The stream chunk
   */
  abstract translateStreamChunk(
    model: string,
    chunk: unknown,
    options?: Partial<ICompletionOptions>
  ): { done: boolean; chunk?: ICompletionResponseChunk };

  /**
   * [NON-STREAM]
   * Translate a chunk from the Bedrock runtime to a completion response chunk.
   * which will be used as a callback from the completion function.
   * This is used when the stream option is set to false.
   *
   * @param model The model ID.
   * @param chunk The response
   */
  abstract translateChunk(
    model: string,
    chunk: unknown,
    options?: Partial<ICompletionOptions>
  ): { done: boolean; chunk?: ICompletionResponseChunk };

  /**
   * Push the tool messages to the messages array.
   * This is used to push the tool messages to the messages array.
   */
  abstract pushToolMessages(
    messages: IMessage[],
    tool: IChoiceEndToolUse['tool'],
    result: string,
    thinkingBlocks?: unknown[]
  ): unknown;

  /**
   * Get the models supported by this backend
   */
  abstract getModelInfo(): Promise<ModelInfo[]>;

  /**
   * Translates a Bedrock send error into a user-friendly context overflow error,
   * or re-throws the original. Always throws - return type is `never`.
   */
  private handleBedrockError(err: unknown): never {
    const errName = (err as { name?: string })?.name;
    const errMsg = (err as { message?: string })?.message ?? '';
    if (errName === 'ValidationException' && CONTEXT_OVERFLOW_MESSAGES.some(m => errMsg.includes(m))) {
      Logger.globalInstance.warn(
        '[ContextOverflow] Bedrock ValidationException: input too long — surfacing user-friendly error'
      );
      throw new Error(
        `Context overflow: the conversation is too long for the current model. Please start a new quest or shorten the conversation.`,
        { cause: err }
      );
    }
    // Log unmatched ValidationExceptions so any future Bedrock message rewording is
    // immediately visible in CloudWatch rather than silently falling through.
    if (errName === 'ValidationException') {
      Logger.globalInstance.warn(
        `[BedrockValidationException] Unrecognized ValidationException — update match string if this is a context overflow: ${errMsg}`
      );
    }
    throw err;
  }

  /**
   * Returns the context window size (in tokens) for the given model.
   * Returns 0 if unknown - pre-flight check is skipped in that case.
   * Subclasses override to enable proactive context overflow detection.
   */
  protected getModelContextWindow(_model: string): number {
    return 0;
  }

  /** Output reservation must match any provider-specific limit applied to the payload. */
  protected getEffectiveMaxOutputTokens(options: Partial<ICompletionOptions>, _model?: string): number {
    return typeof options.maxTokens === 'number' ? options.maxTokens : 4096;
  }

  /**
   * Text is ~4 chars/token. An image is priced by its dimensions and a PDF by its pages, not by
   * encoded size: as text, their base64 would get them pruned as oversized.
   */
  protected estimateInputTokens(body: string): number {
    let imageCount = 0;
    let pdfTokens = 0;
    const textOnly = JSON.stringify(JSON.parse(body), (_key, value: unknown) => {
      if (isPdfBlock(value)) {
        pdfTokens += estimatePdfTokens(value.source.data);
        return { ...value, source: { ...value.source, data: '' } };
      }
      if (!isImageBlock(value)) return value;
      imageCount += 1;
      return { type: value.type };
    });
    return Math.ceil(textOnly.length / 4) + imageCount * IMAGE_TOKEN_ESTIMATE + pdfTokens;
  }

  /**
   * Prune the oldest non-system conversation messages to shrink an over-budget
   * payload. System messages (prompt/instructions) and the final message
   * (the current user turn, or the trailing tool_result during recursive tool
   * calls) are always preserved. After dropping the oldest `dropCount` conversation
   * messages, leading orphans are cascade-dropped so the kept window starts with a
   * clean `user` turn - Anthropic/Bedrock rejects a window that starts with an
   * assistant message or with an unmatched `tool_result`.
   */
  protected pruneOldestConversationMessages(messages: IMessage[], dropCount: number): IMessage[] {
    // Preserve all leading system messages - the prompt/instructions live at the top.
    let systemEnd = 0;
    while (systemEnd < messages.length && messages[systemEnd].role === 'system') {
      systemEnd++;
    }
    const systemMessages = messages.slice(0, systemEnd);
    const conversation = messages.slice(systemEnd);

    // Never drop the final message - the model must respond to it.
    const maxDroppable = conversation.length - 1;
    if (maxDroppable <= 0) {
      return messages;
    }

    let kept = conversation.slice(Math.min(dropCount, maxDroppable));

    // Cascade-drop leading orphans: an assistant message or an unmatched tool_result
    // at the head of the window is invalid. Dropping an assistant tool_use exposes
    // its following tool_result (now also a leading orphan), dropped on the next
    // pass - leaving a clean user turn. The length guard protects the final message.
    while (kept.length > 1 && (kept[0].role === 'assistant' || this.isToolResultMessage(kept[0]))) {
      kept = kept.slice(1);
    }

    return [...systemMessages, ...kept];
  }

  /** True when a user message carries a tool_result block (needs a preceding tool_use). */
  private isToolResultMessage(message: IMessage): boolean {
    return (
      message.role === 'user' &&
      Array.isArray(message.content) &&
      message.content.some((block: { type?: string }) => block.type === 'tool_result')
    );
  }
}
