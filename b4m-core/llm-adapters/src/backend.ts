// Interfaces and definitions for abstracting away the details of talking to an LLM.
// We break down the general tasks performed by an API into a set of interfaces.
//
// Tasks:
//  - Tokenizing/embedding
//  - Text completion
//  - Question/answer (Chat)

import {
  IMessage,
  type ModelInfo,
  type ReasoningEffort,
  type ICacheStrategy,
  type CacheUsageStats,
  type ResponseFormat,
  type StreamChannel,
  type ToolStarted,
  type ToolSearchServerTool,
  type ProviderBlock,
  type TurnUsage,
  type IOpenAiNativeUsageObservations,
} from '@bike4mind/common';
import type { AnthropicEffort } from './thinkingParams';
import type { DegenerateStreamGuardOptions } from './degenerateStreamGuard';
import type { RecordableToolUse } from './recordToolResult';
import type { DowngradedToolChoice } from './forcedToolChoice';
import type { ThinkingMeter } from './thinkingMeter';

/**
 * Maximum number of recursive tool calls to prevent infinite loops. A session may raise it up to
 * MAX_TOOL_CALLS_CEILING (@bike4mind/common constants/llmLimits.ts).
 */
export const DEFAULT_MAX_TOOL_CALLS = 10;

export interface ITokenizingBackend {}

export enum ChoiceStatus {
  STREAM = 'stream',
  END = 'end',
}

interface IChoiceBase {
  chunkText?: string | null;
  /** Set when chunkText is reasoning rather than reply prose; see StreamChannel. */
  channel?: StreamChannel;
  /**
   * Whether chunkText is a tool-call argument fragment. Adapters whose prose shares a choice index
   * with a tool call must set this; left undefined, a chunk at an index whose tool name is already
   * known is treated as an argument fragment.
   * While a tool is streaming, only `false` choices are forwarded to the client as text. An
   * argument fragment (`true`) must arrive after the choice that carries its `tool` header.
   */
  toolArguments?: boolean;
  index: number;
  status: ChoiceStatus;
  statusEndReason?: ChoiceEndReason;
  tool?: {
    name: string;
    id: string;
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

export interface IChoiceStream extends IChoiceBase {
  status: ChoiceStatus.STREAM;
  chunkText: string;
}

export enum ChoiceEndReason {
  COMPLETE = 'complete',
  STOP = 'stop',
  TOOL_USE = 'tool_use',
}

export interface IChoiceEndStop extends IChoiceBase {
  status: ChoiceStatus.END;
  statusEndReason: ChoiceEndReason.STOP;
}

export interface IChoiceEndComplete extends IChoiceBase {
  status: ChoiceStatus.END;
  statusEndReason: ChoiceEndReason.COMPLETE;
}

export interface IChoiceEndToolUse extends IChoiceBase {
  status: ChoiceStatus.END;
  statusEndReason: ChoiceEndReason.TOOL_USE;
  tool: {
    name: string;
    id: string;
    parameters: string;
  };
}

export type IChoiceEnd = IChoiceEndStop | IChoiceEndComplete | IChoiceEndToolUse;

export type IChoice = IChoiceStream | IChoiceEnd;

/**
 * A tool's own judgment of one of its results, fed to the agent confidence gate.
 * `deterministic` when the tool recognizes a result it produced itself (a known failure
 * message, a schema failure); `heuristic` when it is inferring quality from the content.
 */
export type ToolResultScore = {
  /** 0-1; the agent gate pauses a run when an iteration's average falls below its threshold. */
  confidence: number;
  source: 'deterministic' | 'heuristic';
};

/** Returns `undefined` for a result it has no opinion on, deferring to the agent's default scoring. */
export type ToolResultValidator = (result: string) => ToolResultScore | undefined;

export interface ICompletionOptionTools {
  toolFn: (parameters?: unknown, apiKey?: string) => Promise<string>;
  /** Scores this tool's results for the agent confidence gate (ReActAgent.scoreToolResult). */
  validateResult?: ToolResultValidator;
  toolSchema: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: {
        [key: string]: {
          type?: string;
          description: string;
          enum?: string[] | number[];
          additionalProperties?: unknown;
          items?: unknown;
          oneOf?: Array<{ type: string; items?: unknown }>;
        };
      };
      additionalProperties?: boolean;
      required?: string[];
    };
    strict?: boolean;
    /** Anthropic tool search; set only by the completions path, which drops it for every other adapter. */
    defer_loading?: boolean;
  };
  _isMcpTool?: boolean; // Flag to identify MCP tools (enables tool chaining for MCP only)
  _isCustomMcpTool?: boolean; // Flag for user-added custom connector tools (their results are untrusted data)
  /**
   * The artifact MIME type this tool's results may carry, exactly as its `<artifact type="...">`
   * spells it. Set only from a trusted tool registration (services ToolDefinition), never by an
   * MCP server. Built-in emitters are pinned in common TOOL_ARTIFACT_EMITTERS, which wins.
   */
  artifactType?: string;
  /**
   * Fire-and-forget tool whose result the model never needs to read: when a round already
   * streamed answer text and every tool it called carries this flag, the adapter ends the
   * turn instead of making the follow-up model call (which would only restate the answer).
   * Decided by shouldEndTurnAfterTools (executeToolsBatch.ts). Never honored from MCP servers.
   */
  endsTurnAfterText?: boolean;
}

/**
 * What just arrived from the provider. `bytes` is raw traffic with no parsed event, such as the
 * keepalives a silently thinking model sends.
 */
export type TurnStreamEventKind = 'bytes' | 'event' | 'thinking' | 'tool_call';

/**
 * Receives the timing a backend observes inside one chat turn. Every call is synchronous
 * and must not throw - a telemetry fault must never fail the completion.
 */
export interface TurnTelemetrySink {
  /** Time spent waiting for a provider concurrency slot before one API request, in ms. */
  onSemaphoreWait: (waitMs: number) => void;
  /** A retry the backend scheduled for a failed API request, before its backoff sleep. */
  onRetry: (event: { error: Error; delayMs: number; model: string }) => void;
  /**
   * Stream activity that never reaches the text callback, so a quiet turn can be told from a dead
   * one. Called per event: it must stay in memory. Never carries content.
   */
  onStreamEvent?: (kind: TurnStreamEventKind) => void;
}

export interface ICompletionOptions {
  maxTokens?: number;
  /**
   * Hard ceiling on the output budget sent to the provider, applied after any backend-side
   * sizing that can raise maxTokens (the adaptive-thinking floor, a legacy thinking budget,
   * Gemini's thinking reserve). Billing sets it so a round never costs more than the holder
   * can pay; see completionCreditBudget in @bike4mind/services.
   */
  outputTokenCeiling?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  stop?: string | string[] | null;
  n?: number;
  logprobs?: number;
  echo?: boolean;
  stream?: boolean;
  /**
   * Set when a caller renders reply text live (e.g. the CLI TUI). Backends that
   * stream text out early must stop retrying once text has gone out, so callers
   * with no live view leave this unset and keep full retry and fallback.
   */
  streamText?: boolean;
  /**
   * Set by a caller with no fallback loop (the completions API or ReActAgent): a safety-classifier refusal settles
   * with stopReason 'refusal' even when the model's refusalFallback is on, instead of throwing.
   */
  settleRefusal?: boolean;
  bestOf?: number;
  logitBias?: { [key: string]: number };
  tools: ICompletionOptionTools[];
  /**
   * Provider-run tools sent verbatim after `tools` (Claude adapters only; see completionsSupportsToolSearch).
   * Never executed locally: their blocks come back as CompletionInfo.providerBlock.
   */
  providerTools?: ToolSearchServerTool[];
  /** If false, backend returns tool calls without executing (for CLI). Default: true */
  executeTools?: boolean;
  /**
   * Skip the model-identity reminder the backend appends to the system parameter.
   * For callers whose contract is a bare completion (API promptMode raw): with this
   * set and no system messages, the request carries no system parameter at all.
   */
  omitIdentityReminder?: boolean;
  /**
   * The current_model_details tool carries the model identity for this call, so the identity line
   * is left out while `tools` is non-empty. Separate from `omitIdentityReminder` because adapter
   * recursions that drop `tools` must bring the line back, whereas a raw turn never gets it.
   */
  identityViaTool?: boolean;
  /**
   * Registry display name (ModelInfo.name) of the model serving THIS call, used in the identity
   * reminder. Set per hop so a fallback names the fallback model; unset keeps the raw-id wording.
   */
  modelDisplayName?: string;
  /** Model id the identity reminder names in place of the serving model's, with modelDisplayName to match. */
  modelIdentityId?: string;
  /**
   * Controls which tool the model should use.
   * - 'auto': Model decides whether to call a tool (default)
   * - 'required': Model must call at least one tool
   * - { type: 'function', function: { name: string } }: Forces a specific function call
   * @see https://platform.openai.com/docs/api-reference/chat/create#chat-create-tool_choice
   */
  tool_choice?: 'auto' | 'required' | { type: 'function'; function: { name: string } };
  /**
   * Whether to enable parallel function calling. Set to false for structured outputs.
   * When using tool_choice to force a specific function, set this to false.
   * @see https://platform.openai.com/docs/guides/function-calling
   */
  parallel_tool_calls?: boolean;
  thinking?: {
    enabled: boolean;
    budget_tokens: number;
  };
  stop_sequences?: string[];
  abortSignal?: AbortSignal;
  /**
   * Use single-attempt SDK requests with abort-aware retries owned by the adapter.
   * Requires abortSignal and stream:false text, without tools, structured output, or evaluation.
   * 'single-attempt' also disables adapter retries on backends that advertise supportsSingleAttempt.
   * OpenAI and Anthropic also reject a response without measured usage; Bedrock does not, and reports
   * missing usage as zero tokens, so callers that meter on it must check for that themselves.
   * Omit for the backend's default retry behavior.
   */
  retryMode?: 'abort-aware' | 'single-attempt';
  /**
   * Auto-classified query complexity used to determine reasoning effort
   * when reasoningEffort is not explicitly set
   */
  complexity?: 'simple' | 'contextual' | 'complex';
  /**
   * Explicit reasoning effort level. Read by the OpenAI (reasoning models: O1, O3, GPT-5 series),
   * Kimi (K3 only), DeepSeek and Anthropic (direct and Bedrock; see planReasoningEffort) backends;
   * ignored by the others (Gemini, xAI, Ollama). An explicit `thinking`/questMaster request wins on Anthropic.
   * When set, overrides the auto-classification from complexity
   * @see https://platform.openai.com/docs/guides/reasoning
   */
  reasoningEffort?: ReasoningEffort;
  /**
   * Explicit effort for an Anthropic turn, in Anthropic's own five-level vocabulary
   * (`output_config.effort`). Takes precedence over `reasoningEffort`, which is mapped
   * into that vocabulary when this is unset. Read only on a turn with thinking enabled (or a
   * QuestMaster turn), where unsetting both sends resolveAnthropicEffort's per-model default;
   * a turn without thinking ignores this field. This exists alongside `reasoningEffort` rather
   * than replacing it because Anthropic's 'max' has no OpenAI counterpart and
   * `ReasoningEffort` is forwarded to OpenAI's `reasoning_effort` verbatim.
   */
  anthropicEffort?: AnthropicEffort;
  /**
   * Set when `reasoningEffort` / `thinking` came from the end caller rather than a route default.
   * Anthropic direct only: a json_schema `responseFormat` then leaves the forced tool, which cannot
   * run alongside thinking, for native structured outputs when the plan is adaptive thinking.
   */
  explicitReasoning?: boolean;
  _internal?: {
    evaluation?: {
      admit(model: ModelInfo, wireModel: string, outputLimit: number): Promise<void>;
      reconcile(usage: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        reasoningTokens?: number;
        cacheWrite5mTokens?: number;
        cacheWrite1hTokens?: number;
      }): Promise<void>;
      unknown(): Promise<void>;
    };
    toolCallCount?: number; // Internal counter for tracking recursive tool calls (do not set manually)
    /** Set by anthropicBackend when a turn starts from another provider's tool history; keeps thinking off for its remaining rounds. */
    thinkingSuppressed?: boolean;
    /** Epoch ms of the first round of this chat turn; set once, carried through recursive tool rounds (timing logs only). */
    requestStartedAt?: number;
    /** Per-request override for the recursive tool-call ceiling (defaults to DEFAULT_MAX_TOOL_CALLS).
     * When the count hits this, tools are stripped so the model must answer - lowered by
     * some product surfaces so an eager model can't burn round-trips re-emitting capped tool calls. */
    maxToolCalls?: number;
    enableIdleTimeout?: boolean; // Enable idle timeout detection for streaming (Anthropic only)
    enableRequestTimeout?: boolean; // Enable request-level timeout for API calls that hang before streaming (Anthropic only)
    idleTimeoutMs?: number; // Custom idle timeout in milliseconds (defaults to 90s standard, 180s thinking)
    /**
     * Tuning/kill-switch for the degeneration guard, which aborts a stream that
     * has stopped making progress and is repeating itself (Anthropic only so
     * far). ON by default with conservative thresholds - see
     * degenerateStreamGuard.ts. Pass `{ enabled: false }` to opt a surface out.
     */
    degenerateStreamGuard?: DegenerateStreamGuardOptions;
    /**
     * Multi-turn token accumulators threaded through recursive complete() calls.
     * Each provider API call (every tool round-trip) is billed independently;
     * the terminal turn emits the accumulated total to cb so credit tracking
     * sees full multi-turn usage despite cliCompletions' assign-not-add pattern.
     * Internal - do not set manually.
     */
    accumInputTokens?: number;
    accumOutputTokens?: number;
    /**
     * Cache token accumulators (Anthropic family): the provider bills cache
     * read/write PER API call, so multi-turn tool sessions must sum them like
     * input/output or settlement undercounts every turn before the last.
     */
    accumCacheReadTokens?: number;
    accumCacheWriteTokens?: number;
    /** Per-request usage so far in this chain, appended (not summed) per round-trip; see CompletionInfo.turnUsage. */
    accumTurnUsage?: TurnUsage[];
    /** Stays undefined until a turn reports a count - see reasoningTokens.ts. */
    accumReasoningTokens?: number;
    /**
     * Multi-turn tool-call accumulator threaded through recursive complete() calls
     * (Ollama). Consumers assign rather than append functionCalls on each callback,
     * so the terminal turn must emit the full accumulated list or earlier tool
     * calls are lost. Internal - do not set manually.
     */
    accumToolsUsed?: Array<RecordableToolUse>;
    /**
     * Ids of tool_use blocks minted LIVE during this same completion chain (Gemini only) -
     * threaded through recursive complete() calls so formatMessagesIntoGeminiContent can tell
     * a block it just generated apart from one reconstructed from persisted history by
     * fetchAndProcessPreviousMessages's replay path. Both can lack a thought_signature, but
     * only the replayed case is a guaranteed-missing signature this backend should degrade for;
     * a live call missing one is the pre-existing, already-handled "Gemini rejects the request"
     * case. Internal - do not set manually.
     */
    liveToolUseIds?: string[];
    /**
     * The single recursive-artifact-echo guard for this whole tool-chaining chain - created
     * lazily by whichever level first streams an artifact, then threaded UNCHANGED through
     * every deeper recursive complete() call so text buffered at one level and an artifact
     * emitted by a CHAINED tool call several levels deeper stay in one true generation order
     * (Anthropic/Gemini/Bedrock keep tools available on the recursive call to enable chaining).
     * A fresh guard per level would either delete a legitimate chained artifact alongside the
     * echo it exists to catch, or let the artifact bypass buffered text ahead of it and arrive
     * out of order - see createRecursiveArtifactGuard. Set once, at the first level that needs
     * it, via `options._internal?.artifactGuard ?? createRecursiveArtifactGuard(cb)`; only that
     * level calls `flush()`. Internal - do not set manually.
     */
    artifactGuard?: {
      // Method signature on purpose: bivariant params let a backend callback with required or
      // optional `info` fit here and back (LooseCompletionCallback in toolStreamingHelper.ts reuses it).
      callback(text: (string | null | undefined)[], info?: CompletionInfo): Promise<void>;
      emitArtifact: (results: string[], info: CompletionInfo) => Promise<void>;
      markDelivered: (markup: string) => void;
      flush: () => Promise<void>;
    };
    /**
     * A forced tool_choice the model cannot accept, downgraded to `auto` on the first turn and
     * re-applied unchanged on every recursive turn (see forcedToolChoice.ts). Anthropic only.
     * Internal - do not set manually.
     */
    downgradedToolChoice?: DowngradedToolChoice;
    /** Set on anthropicBackend's one retry after a strict schema rejection, so it never retries again. Internal. */
    strictSchemaRetried?: boolean;
    /**
     * Per-turn timing sink, set by ChatCompletionProcess and threaded unchanged through recursive
     * tool rounds so every round's semaphore wait and transport retry lands on one turn record.
     * Anthropic and OpenAI only so far. Internal - do not set manually.
     */
    turnTelemetry?: TurnTelemetrySink;
    /** Per-turn, set by ChatCompletionProcess and threaded like turnTelemetry. Claude, OpenAI and Gemini only. */
    thinkingMeter?: ThinkingMeter;
    /**
     * Aborting it ends the open stream as an idle timeout would, before the timer is due, so the
     * caller's own retry follows. Not a cancel: see `abortSignal`. Anthropic only.
     */
    giveUpOnStreamSignal?: AbortSignal;
  };
  /** Provider-agnostic caching strategy configuration */
  cacheStrategy?: ICacheStrategy;
  /**
   * Structured-output contract. When set to `{ type: 'json_schema', ... }`,
   * native-mode providers (OpenAI, and Anthropic models without forced tool use or with an
   * `explicitReasoning` adaptive-thinking request) pass the schema through to the API; tool-mode
   * providers (Anthropic) synthesize a single tool from the schema and force
   * `tool_choice: { type: 'tool', name }`; best-effort providers (Bedrock, Gemini,
   * xAI, Ollama) inject a "respond with JSON matching this schema" instruction.
   * The selected mode is reported back via `CompletionInfo.responseFormatMode`
   * so callers can decide whether to post-validate.
   */
  responseFormat?: ResponseFormat;
  /**
   * Execute all tool calls returned in a single LLM turn in parallel using Promise.allSettled.
   * Results are injected back in original order so the conversation history is always consistent.
   * Set to false to fall back to sequential execution (e.g., for tools with shared mutable state).
   * Default: true
   */
  parallelToolExecution?: boolean;
  /**
   * Maximum number of tools to execute concurrently in a single parallel batch.
   * Prevents resource exhaustion (DB connection pools, API rate limits, memory spikes)
   * when an LLM returns a large number of tool calls in one turn.
   * Only applies when parallelToolExecution is enabled (default: true).
   * Default: 8
   */
  maxParallelTools?: number;
}

export interface ICompletionResponse {
  vendorApiResponseId: string;
  choices: Array<{
    message: string;
    index: number;
    finishReason: 'stop' | 'length';
  }>;
  created: Date;
  model: string;
}

// Receiving a chunk of response:  We can also receive the _whole_
// response in one chunk, so this covers both.  OpenAI has the most
// extensive support (multiple choices for the same reply, streaming
// independently), and the others can cleanly map onto that structure,
// so we use that to model our API.
export interface ICompletionResponseChunk {
  model: string;
  choices: Array<IChoice>;
  /**
   * The provider's end-of-generation reason, already normalized onto the
   * `CompletionInfo.stopReason` vocabulary. Carried on the chunk rather than the
   * choice because ChoiceEndReason has no truncation member: 'stop' and 'length'
   * both map to ChoiceEndReason.STOP, so a translate() that only sets
   * statusEndReason cannot tell a caller the output was cut off. Backends whose
   * complete() derives stopReason from the raw provider response leave this unset.
   */
  stopReason?: string;
  /**
   * Provider-run blocks to surface as CompletionInfo.providerBlock, in response order. A stream chunk's blocks
   * go out where they arrive; `textOffset` places each one within a whole-message chunk's text.
   */
  providerBlocks?: Array<{ providerBlock: ProviderBlock; textOffset: number }>;
}

export type CompletionCallback = (done: boolean, chunk?: ICompletionResponseChunk) => Promise<void>;
export type CompletionInfo = {
  openAiUsageObservations?: IOpenAiNativeUsageObservations;
  /**
   * Set when this chunk is NOT the assistant's prose reply - reasoning, or a raw tool
   * artifact streamed for a renderer. Additive: emission is unchanged and first-party
   * consumers ignore it. Public surfaces use it to drop non-reply text structurally,
   * instead of scanning content for markers that are themselves model text.
   */
  channel?: StreamChannel;
  /** A tool call the provider has just opened; see CompletionInfo.toolStarted in @bike4mind/common. */
  toolStarted?: ToolStarted;
  /** A provider-run block for the caller to echo back; see CompletionInfo.providerBlock in @bike4mind/common. */
  providerBlock?: ProviderBlock;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Provider-reported reasoning/thinking tokens: a SUBSET of `outputTokens`, not
   * additive, and never billed separately. Absent when the provider reported nothing.
   * Same accumulate-across-tool-turns contract as the other token counts.
   */
  reasoningTokens?: number;
  creditsUsed?: number;
  usdCost?: number;
  toolsUsed?: Array<RecordableToolUse>;
  /**
   * The complete assistant message content including thinking blocks.
   * Required for Anthropic extended thinking when tools are used,
   * as subsequent API calls must include thinking blocks.
   */
  thinking?: unknown[];
  /**
   * Tool results from executed tools. Used for conversation history reconstruction.
   */
  toolResults?: Array<{
    tool_use_id: string;
    content: string;
    is_error?: boolean;
  }>;
  /**
   * Prompt caching statistics (if caching was enabled). Diagnostic only: no billing or token
   * accounting reads it, because some adapters set it while keeping the cached tokens inside
   * `inputTokens`. Accounting reads `cacheReadInputTokens`/`cacheCreationInputTokens` below.
   */
  cacheStats?: CacheUsageStats;
  /**
   * Cache token counts in the billing convention: always disjoint from `inputTokens` (an adapter
   * whose `inputTokens` includes cached tokens leaves these unset), so settlement prices each at
   * its own rate. The fields `foldCompletionInfo` in @bike4mind/agents sums into agent totals.
   */
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** The part of cacheCreationInputTokens written with the 1-hour TTL, when the adapter can tell. */
  cacheWrite1hInputTokens?: number;
  /**
   * The same usage broken down per provider request (one entry per tool round-trip), in the
   * same disjoint convention; summing it reproduces the aggregate fields above. Settlement prices
   * it with getTurnsCost because providers pick a long-context tier per request. Absent on adapters
   * that do not report it yet - callers then price the aggregates.
   */
  turnUsage?: TurnUsage[];
  /**
   * How the backend honored `responseFormat`:
   * - 'native': provider's native structured-output API (OpenAI's response_format,
   *   Anthropic's output_config.format)
   * - 'tool_use': synthesized tool with forced tool_choice (Anthropic)
   * - 'best-effort': prompt-only instruction (Bedrock, Gemini, xAI, Ollama)
   * Surfaced to the caller via the `X-B4M-Response-Format-Mode` SSE field so
   * clients know whether to post-validate.
   */
  responseFormatMode?: 'native' | 'tool_use' | 'best-effort';
  /**
   * The provider's reason for ending generation. Anthropic emits its native vocabulary
   * directly: 'end_turn' | 'max_tokens' | 'tool_use' | 'stop_sequence' | 'pause_turn'.
   * Every other backend normalizes its own native value onto this same vocabulary via
   * the helpers in stopReason.ts, which also emit the OpenAI/Gemini/Ollama-native
   * 'stop' as a first-class clean-finish value alongside Anthropic's 'end_turn'.
   * 'max_tokens' means the output was truncated against the token ceiling - used
   * downstream to flag truncated artifacts and surface a recovery UI. The client's
   * CLEAN_FINISH_REASONS (apps/client/app/utils/replyTruncation.ts) is the authoritative set
   * of values treated as a clean finish; anything else - including an unrecognized
   * provider value passed through unchanged - falls through to the truncation heuristic.
   */
  stopReason?: string;
};

export interface ICompletionBackend {
  /** This instance accepts single-attempt text completion and dispatches it without retries. */
  readonly supportsSingleAttempt?: boolean;

  /**
   * The currently selected model for this backend instance
   */
  currentModel: string;

  /**
   * function that handles the API completion request to different LLM models
   *
   * @param model LLM model being used
   * @param messages Array of messages to be sent to the LLM
   * @param options LLM API options
   * @param callback Callback function which handle the received streamed text from the LLM
   * */
  complete(
    model: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>,
    callback: (text: (string | null | undefined)[], completionInfo?: CompletionInfo) => Promise<void>
  ): Promise<void>;

  /**
   * Push tool call + result messages into the conversation history.
   * Each backend formats these according to its provider's API requirements
   * (e.g., OpenAI uses role=tool, Anthropic uses tool_use/tool_result content blocks).
   */
  pushToolMessages(
    messages: IMessage[],
    tool: IChoiceEndToolUse['tool'],
    result: string,
    thinkingBlocks?: unknown[]
  ): void;

  /**
   * Surgically replace the observation content on the most recent `tool_result`
   * message (Anthropic-style) OR the most recent `role: 'tool'` message
   * (OpenAI-style) whose tool-call id matches `toolCallId`. Used by the agent
   * executor's resume-after-handoff path to inject a Lambda-dispatched
   * subagent's terminal answer into the parent's message history without
   * breaking LLM message coherence (Anthropic rejects consecutive same-role
   * messages, so we replace in place rather than appending).
   *
   * Throws if no matching message is found. Optional - backends that don't
   * yet support subagent delegation can omit; callers should detect and fail
   * with a clear error.
   */
  replaceLastToolResultObservation?(messages: IMessage[], toolCallId: string, newObservation: string): void;

  /**
   * Find the LLM-assigned id of the most recent tool call matching `toolName`.
   * Provider-specific: Anthropic scans assistant messages for `tool_use` content
   * blocks; OpenAI scans `assistant.tool_calls`. Returns `undefined` if no
   * matching call is found. Optional, paired with `replaceLastToolResultObservation`
   * - both are needed for the subagent-handoff resume path.
   */
  getLatestToolCallId?(messages: IMessage[], toolName: string): string | undefined;

  /**
   * Get the supported models' info for this backend
   */
  getModelInfo(): Promise<ModelInfo[]>;

  /**
   * Hand the backend the catalog view of the model it was just resolved for.
   * Called once by getLlmByModel, before `complete()`. A builder that reads it
   * prefers `dispatchProfile` over its hardcoded id tables, which is what lets a
   * model this build has no id knowledge of get a correctly shaped request
   * instead of a 400. Optional: a backend whose request shape is id-independent
   * has nothing to read. Gemini and xAI also gate cache-read forwarding on this
   * record, so for them it must be the record settlement prices with.
   */
  setDispatchModel?(info: ModelInfo): void;
}

/**
 * Shared implementation for backends whose `messages` array stores Anthropic-canonical
 * `tool_result` content blocks (Anthropic, Bedrock Anthropic). Mutates in place.
 */
export function replaceLastToolResultObservationCanonical(
  messages: IMessage[],
  toolCallId: string,
  newObservation: string
): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (
        block &&
        typeof block === 'object' &&
        (block as { type?: string }).type === 'tool_result' &&
        (block as { tool_use_id?: string }).tool_use_id === toolCallId
      ) {
        (block as { content: string }).content = newObservation;
        return;
      }
    }
  }
  throw new Error(
    `replaceLastToolResultObservation: no Anthropic-style tool_result block with tool_use_id="${toolCallId}" found in messages`
  );
}

/**
 * Shared implementation for OpenAI-style backends that store separate
 * `role: 'tool'` messages with `tool_call_id`. Mutates in place.
 */
export function replaceLastToolResultObservationOpenAI(
  messages: IMessage[],
  toolCallId: string,
  newObservation: string
): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as IMessage & { tool_call_id?: string };
    if (msg.role === 'tool' && msg.tool_call_id === toolCallId) {
      (msg as { content: string }).content = newObservation;
      return;
    }
  }
  throw new Error(
    `replaceLastToolResultObservation: no role=tool message with tool_call_id="${toolCallId}" found in messages`
  );
}

/**
 * Shared implementation for `getLatestToolCallId` on Anthropic-canonical
 * backends. Scans assistant messages backwards for `tool_use` content blocks
 * with matching `name`. Returns the `id` field (LLM-assigned tool-call id).
 *
 * Tie-break: when a single assistant message contains multiple matching
 * `tool_use` blocks (parallel tool use), this returns the LAST block in array
 * order - symmetric with `getLatestToolCallIdOpenAI`. Iterates content blocks
 * in reverse for consistency.
 */
export function getLatestToolCallIdCanonical(messages: IMessage[], toolName: string): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    if (!Array.isArray(msg.content)) continue;
    for (let j = msg.content.length - 1; j >= 0; j--) {
      const block = msg.content[j];
      if (
        block &&
        typeof block === 'object' &&
        (block as { type?: string }).type === 'tool_use' &&
        (block as { name?: string }).name === toolName
      ) {
        return (block as { id?: string }).id;
      }
    }
  }
  return undefined;
}

/**
 * Shared implementation for `getLatestToolCallId` on OpenAI-style backends.
 * Scans assistant messages backwards for a `tool_calls` array (set by
 * `pushToolMessages`) containing a function call with matching `name`.
 *
 * Tie-break: when a single assistant message contains multiple matching calls
 * (parallel tool use), this returns the LAST entry in `tool_calls` array order.
 * Callers that need to disambiguate between parallel calls must track the id
 * at dispatch time rather than recover it from history.
 */
export function getLatestToolCallIdOpenAI(messages: IMessage[], toolName: string): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as IMessage & {
      tool_calls?: Array<{ id?: string; function?: { name?: string } }>;
    };
    if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue;
    for (let j = msg.tool_calls.length - 1; j >= 0; j--) {
      const call = msg.tool_calls[j];
      if (call.function?.name === toolName && call.id) return call.id;
    }
  }
  return undefined;
}
