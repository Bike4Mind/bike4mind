import {
  assertMeasuredProviderUsage,
  getAbortAwareRetrySignal,
  reportUsageOnAbort,
  retryAbortAware,
} from './abortAwareRetry';
import { Anthropic, RateLimitError } from '@anthropic-ai/sdk';
import { providerFetchOptions } from './providerDispatcher';
import { assertAnthropicEvaluationWire, anthropicEvaluationUsage } from './anthropicEvaluation';
import { reconcileAfterDispatch } from './evaluationReconcile';
import type {
  MessageCreateParamsBase,
  ContentBlock,
  JSONOutputFormat,
  RawMessageStreamEvent,
  Tool,
} from '@anthropic-ai/sdk/resources/messages';
import { CloudWatchClient, PutMetricDataCommand, StandardUnit } from '@aws-sdk/client-cloudwatch';
import {
  ChatModels,
  BadRequestError,
  EmptyConversationError,
  createThinkMarkerEscaper,
  IMessage,
  MessageContentText,
  ModelBackend,
  NO_TEMPERATURE_MODELS,
  PermissionDeniedError,
  estimateStreamedOutputTokens,
  resolveApiSurface,
  THINK_OPEN_TAG,
  TOOL_SEARCH_BLOCK_TYPES,
  type ApiSurface,
  type ModelInfo,
  type ToolSearchServerTool,
  type TurnUsage,
} from '@bike4mind/common';
import { federatedAnthropicCredentials } from './anthropicFederation';
import { closeThinkMarker } from './thinkMarkers';
import { selectedWifTokenSource } from './wifTokenSource';
import { executeToolsBatch, shouldEndTurnAfterTools, toolFailureLogLevel } from './executeToolsBatch';
import { replayableText } from './replayPreToolText';
import { recordToolResult, type RecordableToolUse } from './recordToolResult';
import {
  CompletionInfo,
  DEFAULT_MAX_TOOL_CALLS,
  IChoiceEndToolUse,
  ICompletionBackend,
  ICompletionOptionTools,
  ICompletionOptions,
  replaceLastToolResultObservationCanonical,
  getLatestToolCallIdCanonical,
} from './backend';
import { Logger } from '@bike4mind/observability';
import { normalizeProviderCredential, type ProviderCredentialSpec } from './providerAuth';
import { resolveCredentialBeforeSend } from './providerCredentialResolution';
import { handleToolResultStreaming, createRecursiveArtifactGuard, declaredArtifactType } from './toolStreamingHelper';
import {
  ensureToolPairingIntegrity,
  normalizeToolUseInputs,
  stripAllToolBlocks,
  stripToolDependentMessages,
} from './toolPairingUtils';
import { capCacheControlMarkers, getCachingAdapter, logCacheStats } from './caching/adapters';
import { systemContentToText } from './systemContent';
import { sortToolsForStableCacheKey } from './caching/stableToolOrder';
import { toAnthropicContent } from './anthropicContent';
import { anthropicBetaHeader, PROMPT_CACHING_BETA, TOOL_CHANGES_BETA } from './toolChanges';
import {
  isToolChangeMessage,
  withRetry,
  isUserInitiatedAbort,
  isRetryableError,
  stripToolArtifactMarkup,
  ARTIFACT_DELIVERED_PLACEHOLDER,
  ARTIFACT_REMOVED_PLACEHOLDER,
} from '@bike4mind/common';
import {
  buildThinkingParams,
  effortForComplexity,
  applyAnthropicOutputCeiling,
  continuesToolTurnWithoutThinking,
  isAdaptiveThinkingByDefault,
  planReasoningEffort,
  resolveAnthropicEffort,
  resolveOutputMaxTokens,
  supportsAnthropicEffort,
  THINKING_ANSWER_HEADROOM_TOKENS,
  type AnthropicEffort,
  type ReasoningEffortPlan,
  type ThinkingConfig,
  thinkingTurnedOff,
} from './thinkingParams';
import { DispatchModel } from './dispatchModel';
import { logAnthropicLimitResponse, pickRateLimitHeaders } from './anthropicRateLimitLog';
import { openObservedMessageStream } from './anthropicObservedStream';
import {
  createAnthropicRequestTimeoutError,
  createAnthropicStreamTimeoutError,
  type LlmStreamTimeoutKind,
} from './llmTimeoutErrors';
import { SafetyRefusalError } from './llmRefusalErrors';
import { addReasoningTokens, reasoningTokensField, reasoningTokensFromUsage } from './reasoningTokens';
import { acquireSlot, type SlotRelease } from './_anthropicSemaphore';
import { appendIdentityReminder, buildIdentityReminder, shouldOmitIdentityReminder } from './identityReminder';
import {
  appendSystemText,
  buildStructuredOutputFormat,
  declaresOpenObject,
  buildToolUseInstruction,
  downgradeForcedToolChoice,
  hasCitationsEnabled,
  isStrictSchemaRejection,
  markToolStrict,
  withStrictOff,
} from './forcedToolChoice';
import { buildJsonSchemaInstruction } from './responseFormatHelpers';
import { logToolRound, summarizeToolOutcomes } from './toolRoundTiming';
import { isTransportError } from './transportRetry';
import {
  createDegenerateStreamGuard,
  DEGENERATE_STREAM_STOP_REASON,
  type DegenerateStreamVerdict,
} from './degenerateStreamGuard';

type ExtendedMessageCreateParams = Omit<MessageCreateParamsBase, 'thinking'> & {
  thinking?: ThinkingConfig['thinking'] | { type: 'disabled' };
  output_config?: { effort?: AnthropicEffort; format?: JSONOutputFormat };
};

interface ToolUseEvent {
  type: 'tool_use';
  name: string;
  input: Record<string, unknown>;
  id: string;
}

const TEMPERATURE_ONLY_MODELS = [
  ChatModels.CLAUDE_4_5_SONNET,
  ChatModels.CLAUDE_4_1_OPUS,
  ChatModels.CLAUDE_4_5_HAIKU,
  ChatModels.CLAUDE_4_5_OPUS,
  ChatModels.CLAUDE_4_6_SONNET,
  ChatModels.CLAUDE_4_6_OPUS,
];

// Timeout constants for detecting streaming hangs (known anthropic-sdk streaming-hang bug)
/**
 * Trusted constructor sentinel meaning "authenticate through Anthropic workload identity federation": the
 * client is built with no key, so the SDK resolves ANTHROPIC_FEDERATION_RULE_ID,
 * ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_IDENTITY_TOKEN_FILE from the environment. An
 * ANTHROPIC_API_KEY left in the environment still wins, so CI must not set both. With
 * PROVIDER_WIF_TOKEN_SOURCE=aws-sts the credentials come from federatedAnthropicCredentials instead.
 */
export const ANTHROPIC_FEDERATED_KEY = Symbol('ANTHROPIC_FEDERATED_KEY');

const INITIAL_TIMEOUT_MS = 30000; // 30s to first event
const DEFAULT_IDLE_TIMEOUT_MS = 90000; // 90s between events for standard models
const THINKING_IDLE_TIMEOUT_MS = 180000; // 180s for thinking models (can pause during extended thinking)
const REQUEST_TIMEOUT_MS = 60000; // 60s timeout for the initial API request before any streaming starts
const SLOW_MODEL_REQUEST_TIMEOUT_MS = 120000; // 120s for slow/opus-class models that need longer to begin streaming
/**
 * Keepalive pings stretch the idle limit up to this multiple of it, measured from the last real
 * event, so a generation hung behind a live, still-pinging connection is still cut off. This is
 * the whole ceiling before the first event and the floor once events flow, where the ceiling
 * follows max_tokens at KEEPALIVE_MIN_TOKENS_PER_SECOND up to MAX_KEEPALIVE_CEILING_MS.
 */
const KEEPALIVE_SILENCE_CEILING_FACTOR = 2;
// Once events flow, the ceiling follows max_tokens at this floor rate: thinking is billed but can
// stream only pings for minutes, so a fixed multiple of the idle limit kills live generations.
const KEEPALIVE_MIN_TOKENS_PER_SECOND = 50;
// Bounds the max_tokens stretch so a hung generation still reaches the fallback: a 128K request
// would otherwise hold the user for over 40 minutes, and a 15-minute Lambda caller would die first.
const MAX_KEEPALIVE_CEILING_MS = 15 * 60 * 1000;

/**
 * Largest max_tokens the SDK will accept without streaming. It derives a projected
 * duration of 60min * max_tokens / 128000 and throws outright once that exceeds its
 * 10-minute non-streaming ceiling, so the real limit is 128000 * 10 / 60 = 21333.
 * Floored to a round number for headroom against that formula being retuned.
 */
const ANTHROPIC_NONSTREAMING_MAX_TOKENS = 21_000;
// Outside CLEAN_FINISH_REASONS (common/src/utils/stopReasons.ts), so a turn the user
// stopped mid-stream is never reported as a clean finish.
const STREAM_ABORTED_STOP_REASON = 'aborted';

/**
 * Output budget used when the caller names none. Only applies to models that do NOT spend
 * reasoning inside the output budget - resolveOutputMaxTokens sizes the rest for the model,
 * so this value stays the historical one and non-reasoning behavior is unchanged.
 */
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

/**
 * Accumulated multi-turn cache token total. Undefined when zero so turns
 * without cache activity keep the pre-cache callback shape.
 */
const totalCacheTokens = (accum: number, turn: number | undefined): number | undefined => {
  const total = accum + (turn || 0);
  return total > 0 ? total : undefined;
};

type AnthropicUsage =
  | {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
    }
  | undefined;

/**
 * `prior` plus one API call's usage (see CompletionInfo.turnUsage). Anthropic's input_tokens
 * already exclude cache reads/writes, so the fields map across without a split.
 */
export const appendAnthropicTurn = (prior: readonly TurnUsage[] | undefined, usage: AnthropicUsage): TurnUsage[] => {
  const oneHourWrites = usage?.cache_creation?.ephemeral_1h_input_tokens;
  return [
    ...(prior ?? []),
    {
      inputTokens: usage?.input_tokens || 0,
      outputTokens: usage?.output_tokens || 0,
      ...(usage?.cache_read_input_tokens ? { cacheReadInputTokens: usage.cache_read_input_tokens } : {}),
      ...(usage?.cache_creation_input_tokens ? { cacheCreationInputTokens: usage.cache_creation_input_tokens } : {}),
      // Kept even at 0 when reported, so a 5-minute-only turn is not later read as unsplit.
      ...(usage?.cache_creation_input_tokens && typeof oneHourWrites === 'number'
        ? { cacheWrite1hInputTokens: Math.min(oneHourWrites, usage.cache_creation_input_tokens) }
        : {}),
    },
  ];
};

/** The cache_control every breakpoint on a request carries; the 1h TTL is spelled out, 5m is the default. */
export const ephemeralCacheControl = (ttl: '5m' | '1h' | undefined): { type: 'ephemeral'; ttl?: '1h' } =>
  ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };

/**
 * Associates a failed tool call's elapsed time with the thrown error object, so it survives
 * from inside the executeToolsBatch task closure out to the outcome-mapping site below.
 * Keyed by object identity in a WeakMap rather than a property written onto the error itself:
 * a frozen or otherwise non-extensible thrown error (`Object.freeze(new Error(...))`, which some
 * tools throw as immutable singletons) made that property write throw a TypeError in strict
 * mode, masking the original tool error with an unrelated "Cannot add property" one. This never
 * touches the error, so `instanceof PermissionDeniedError` and `.message` keep working
 * unchanged wherever it's read afterward, and entries are collected once the error is.
 */
const toolDurationsByError = new WeakMap<object, number>();

function tagToolDuration<E>(error: E, durationMs: number): E {
  if (error && typeof error === 'object') {
    toolDurationsByError.set(error, durationMs);
  }
  return error;
}

function readToolDuration(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  return toolDurationsByError.get(error);
}

export class AnthropicBackend implements ICompletionBackend {
  private _api: Anthropic;
  private logger: Logger;
  public currentModel: string = '';
  private lastAssistantContent: ContentBlock[] = []; // Store the complete assistant message content for tool use
  // Text emitted ahead of the first tool call, for pushToolMessages to replay on the first
  // tool_use message. Text after that call stays out so replay never reorders it.
  private pendingPreToolText: string | undefined;
  private isThinkingEnabled: boolean = false; // Track if thinking is enabled for current request
  // Opaque, non-PII end-user identifier forwarded as `metadata.user_id` so
  // Anthropic can attribute abuse to an individual user and scope enforcement
  // to them rather than the whole shared platform key. See `toProviderEndUserId`.
  private readonly _endUserId?: string;
  private readonly credential: ProviderCredentialSpec;
  // The federated client, or why it could not be built (then each request falls back).
  private federatedApi?: Anthropic;
  private federationSetupError: unknown;
  private staticApi?: Anthropic;
  // Fairness bucket for the shared Anthropic semaphore: the account behind the request. Differs from
  // _endUserId only for a platform key's end user, whose requests still queue as the key owner's.
  private readonly _tenantKey?: string;
  /** Catalog view of the model being completed; see DispatchModel. */
  private readonly _dispatch = new DispatchModel();

  setDispatchModel(info: ModelInfo): void {
    this._dispatch.set(info);
  }

  private readonly fetchOnce: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    await logAnthropicLimitResponse(this.logger, response, init);
    return response;
  };

  constructor(
    apiKey: string | typeof ANTHROPIC_FEDERATED_KEY | ProviderCredentialSpec,
    logger?: Logger,
    endUserId?: string,
    tenantKey?: string
  ) {
    this.credential = normalizeProviderCredential(apiKey, ANTHROPIC_FEDERATED_KEY);
    this._api = this.initialClient(this.credential);
    this.logger = logger ?? new Logger();
    this._endUserId = endUserId;
    this._tenantKey = tenantKey ?? endUserId;
  }

  private initialClient(credential: ProviderCredentialSpec): Anthropic {
    if (credential.kind !== 'federated') return this.staticClient(credential.key);
    try {
      this.federatedApi = this.buildClient(null);
      return this.federatedApi;
    } catch (err) {
      // Without a fallback key a misconfigured federation is a hard error, as before.
      if (credential.fallbackKey === null) throw err;
      this.federationSetupError = err;
      return this.staticClient(credential.fallbackKey);
    }
  }

  /** True when this backend was told to authenticate through workload identity federation. */
  private get usesFederatedCredentials(): boolean {
    return this.credential.kind === 'federated';
  }

  /**
   * Fix the credential for the next request and return the client that matches it. Runs
   * before anything is sent; see ResolvedProviderCredential for why a later failure never
   * falls back.
   */
  private async clientForNextRequest(signal: AbortSignal | undefined): Promise<Anthropic> {
    const resolved = await resolveCredentialBeforeSend({
      provider: 'anthropic',
      spec: this.credential,
      setupError: this.federationSetupError,
      exchange: () => this.exchangeFederatedToken(),
      logger: this.logger,
      signal,
    });
    // A static or user key keeps the constructor's client; `_api` itself is never reassigned, so
    // concurrent calls on this instance each send on the client their own credential resolved.
    if (resolved.kind === 'static_fallback') return this.staticClient(resolved.key);
    if (resolved.kind !== 'federated') return this._api;
    if (!this.federatedApi) throw new Error('Federated Anthropic credential resolved without a federated client');
    return this.federatedApi;
  }

  /**
   * Run the token exchange up front. The SDK exchanges lazily inside the request, but the
   * provider from federatedAnthropicCredentials caches the token process-wide, so the request
   * then reuses it. The github-actions source (CI only) resolves inside the SDK from env files
   * and has no up-front hook; its exchange failures surface from the request instead.
   */
  private async exchangeFederatedToken(): Promise<void> {
    if (selectedWifTokenSource() !== 'aws-sts') return;
    await federatedAnthropicCredentials()();
  }

  private staticClient(apiKey: string): Anthropic {
    this.staticApi ??= this.buildClient(apiKey);
    return this.staticApi;
  }

  /** A client for `apiKey`, or the federated client for null. */
  private buildClient(apiKey: string | null): Anthropic {
    // Increase maxRetries from default (2) to 5 for better rate limit handling.
    // The SDK has built-in exponential backoff (500ms initial, 8s max, 25% jitter)
    // and respects Retry-After headers from 429 responses.
    // Custom fetch wrapper retries on transport-level TLS errors (TypeError: terminated)
    // which bypass the SDK's built-in HTTP retry logic.
    const retryFetch: typeof fetch = async (input, init) => {
      const MAX_TRANSPORT_RETRIES = 2;
      for (let attempt = 0; attempt <= MAX_TRANSPORT_RETRIES; attempt++) {
        try {
          return await this.fetchOnce(input, init);
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (!isTransportError(err) || attempt === MAX_TRANSPORT_RETRIES) throw err;
          this.logger.warn(
            `[AnthropicBackend] Transport error "${msg}", retry ${attempt + 1}/${MAX_TRANSPORT_RETRIES}`
          );
          await new Promise(r => setTimeout(r, 100 * Math.pow(2, attempt)));
        }
      }
      throw new TypeError('terminated');
    };
    const federated = apiKey === null;
    return new Anthropic({
      // null, not undefined, so an ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN in the env cannot win.
      ...(federated && selectedWifTokenSource() === 'aws-sts'
        ? { apiKey: null, authToken: null, credentials: federatedAnthropicCredentials() }
        : { apiKey: federated ? undefined : apiKey }),
      maxRetries: 5,
      fetch: retryFetch,
      fetchOptions: providerFetchOptions(),
    });
  }

  /**
   * Emit a CloudWatch metric when a rate limit error occurs.
   * @param model - The model that triggered the rate limit
   * @param featureArea - The feature area (mcp-tools, chat, built-in-tools, etc.) for filtering
   */
  private async emitRateLimitMetric(model: string, featureArea: string = 'unknown'): Promise<void> {
    try {
      const client = new CloudWatchClient({
        region: process.env.AWS_REGION || 'us-east-2',
      });

      const command = new PutMetricDataCommand({
        Namespace: 'Lumina5/AnthropicAPI',
        MetricData: [
          {
            MetricName: 'RateLimitError',
            Value: 1,
            Unit: StandardUnit.Count,
            Timestamp: new Date(),
            Dimensions: [
              { Name: 'Model', Value: model },
              // SEED_STAGE_NAME is set via DEFAULT_LAMBDA_ENVIRONMENT in infra/constants.ts
              // and maps to $app.stage. The alarm in infra/alarms.ts filters by Stage dimension.
              // Fallback to 'local' for non-Lambda contexts (local dev, tests).
              { Name: 'Stage', Value: process.env.SEED_STAGE_NAME || 'local' },
              // Feature area helps identify which feature is causing rate limits
              { Name: 'FeatureArea', Value: featureArea },
            ],
          },
        ],
      });

      await client.send(command);
      this.logger.info('[AnthropicBackend] Emitted RateLimitError metric to CloudWatch', { model, featureArea });
    } catch (metricsError) {
      // Log but don't throw - metrics failures shouldn't break the application
      this.logger.warn('[AnthropicBackend] Failed to emit CloudWatch metric', {
        error: metricsError instanceof Error ? metricsError.message : String(metricsError),
      });
    }
  }

  /**
   * Emit a CloudWatch metric when a stream idle timeout occurs.
   */
  private async emitIdleTimeoutMetric(model: string, toolCount: number, eventCount: number): Promise<void> {
    try {
      const client = new CloudWatchClient({
        region: process.env.AWS_REGION || 'us-east-2',
      });

      const stage = process.env.SEED_STAGE_NAME || 'local';
      const timestamp = new Date();
      const command = new PutMetricDataCommand({
        Namespace: 'Lumina5/LLMStreaming',
        // CloudWatch cannot sum across a dimension, so the Stage-only series is what the alarm reads.
        MetricData: [
          [
            { Name: 'Model', Value: model },
            { Name: 'Stage', Value: stage },
          ],
          [{ Name: 'Stage', Value: stage }],
        ].map(dimensions => ({
          MetricName: 'StreamIdleTimeoutTriggered',
          Value: 1,
          Unit: StandardUnit.Count,
          Timestamp: timestamp,
          Dimensions: dimensions,
        })),
      });

      await client.send(command);
      this.logger.info('[AnthropicBackend] Emitted StreamIdleTimeoutTriggered metric to CloudWatch', {
        model,
        toolCount,
        eventCount,
      });
    } catch (metricsError) {
      // Log but don't throw - metrics failures shouldn't break the application
      this.logger.warn('[AnthropicBackend] Failed to emit idle timeout CloudWatch metric', {
        error: metricsError instanceof Error ? metricsError.message : String(metricsError),
      });
    }
  }

  /**
   * Get thinking blocks from the last assistant content.
   * Filters to only include thinking/redacted_thinking blocks.
   * Returns undefined if thinking is disabled or no blocks are present.
   */
  private getThinkingBlocks(): unknown[] | undefined {
    if (!this.isThinkingEnabled) return undefined;
    const blocks = this.lastAssistantContent.filter(
      block => block.type === 'thinking' || block.type === 'redacted_thinking'
    );
    return blocks.length > 0 ? blocks : undefined;
  }

  /** Static model table; the sync twin exists so request shaping can read it. */
  private getModelInfoList(): ModelInfo[] {
    return [
      {
        id: ChatModels.CLAUDE_3_OPUS,
        type: 'text',
        name: 'Claude 3 Opus',
        backend: ModelBackend.Anthropic,
        contextWindow: 200000,
        supportsImageVariation: false,
        max_tokens: 4096,
        can_stream: true,
        pricing: {
          200000: { input: 15 / 1000000, output: 75 / 1000000 }, // $15 / 1M Input tokens, $75 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 4,
        trainingCutoff: '2023-08-01',
        deprecationDate: '2025-06-30',
        description:
          "Anthropic's top-tier Claude 3 model with exceptional reasoning and analysis capabilities. Best for research and complex intellectual tasks.",
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_3_5_HAIKU_ANTHROPIC,
        type: 'text',
        name: 'Claude 3.5 Haiku',
        backend: ModelBackend.Anthropic,
        contextWindow: 200000,
        supportsImageVariation: false,
        max_tokens: 8192,
        can_stream: true,
        pricing: {
          200000: { input: 0.8 / 1000000, output: 4.0 / 1000000 }, // $0.80 / 1M Input tokens, $4.00 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 5,
        supportsTools: true,
        trainingCutoff: '2024-07-01',
        deprecationDate: '2026-02-19',
        description:
          "Anthropic's fast and efficient Claude 3.5 Haiku model with improved reasoning capabilities. Cost-effective for high-volume tasks.",
      },
      {
        id: ChatModels.CLAUDE_3_5_SONNET_ANTHROPIC,
        type: 'text',
        name: 'Claude 3.5 Sonnet',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 200000,
        max_tokens: 8192,
        can_stream: true,
        pricing: {
          200000: { input: 3 / 1000000, output: 15 / 1000000 }, // $3.00 / 1M Input tokens, $15.00 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 2,
        supportsTools: true,
        trainingCutoff: '2024-04-01',
        deprecationDate: '2025-10-22',
        description:
          "Anthropic's balanced Claude 3.5 Sonnet model with enhanced capabilities and improved reasoning. Great all-around performance.",
      },
      {
        id: ChatModels.CLAUDE_3_7_SONNET_ANTHROPIC,
        type: 'text',
        name: 'Claude 3.7 Sonnet',
        backend: ModelBackend.Anthropic,
        contextWindow: 200000,
        supportsImageVariation: false,
        max_tokens: 8192,
        can_stream: true,
        can_think: true,
        pricing: {
          200000: { input: 3 / 1000000, output: 15 / 1000000 }, // $3.00 / 1M Input tokens, $15.00 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 1,
        supportsTools: true,
        trainingCutoff: '2024-11-01',
        deprecationDate: '2025-10-28',
        description:
          "Anthropic's highly capable Claude 3.7 model with excellent reasoning and tool use. Great for complex tasks requiring nuanced understanding.",
      },
      {
        id: ChatModels.CLAUDE_4_OPUS,
        type: 'text',
        name: 'Claude Opus 4',
        backend: ModelBackend.Anthropic,
        contextWindow: 200000,
        max_tokens: 32000,
        can_stream: true,
        can_think: true,
        pricing: {
          200000: {
            input: 15 / 1000000, // $15 per 1M input tokens
            output: 75 / 1000000, // $75 per 1M output tokens
          },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'Anthropic_logo.png',
        rank: 1,
        trainingCutoff: '2024-10-01',
        releaseDate: '2025-05-23',
        // Retired by Anthropic on 2026-06-15; resolveDeprecatedModelId upgrades pinned sessions to Opus 4.8.
        deprecationDate: '2026-06-15',
        description:
          "Anthropic's most advanced Claude 4 model with hybrid reasoning and frontier intelligence. Excellent for coding, agentic search, and creative writing.",
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_4_1_OPUS,
        type: 'text',
        name: 'Claude Opus 4.1',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 200000,
        max_tokens: 32000,
        can_stream: true,
        can_think: true,
        pricing: {
          200000: { input: 15 / 1000000, output: 75 / 1000000 }, // $15 / 1M Input tokens, $75 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 1,
        supportsTools: true,
        trainingCutoff: '2025-08-01',
        releaseDate: '2025-08-06',
        // Retired by Anthropic on 2026-08-05; resolveDeprecatedModelId upgrades pinned sessions to Opus 4.8.
        deprecationDate: '2026-08-05',
        description: 'Claude 4.1 Opus with Anthropic. Iteration with improved performance and reliability.',
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_4_SONNET,
        type: 'text',
        name: 'Claude Sonnet 4',
        backend: ModelBackend.Anthropic,
        contextWindow: 200000,
        max_tokens: 16384,
        can_stream: true,
        can_think: true,
        pricing: {
          200000: {
            input: 3 / 1000000, // $3 per 1M input tokens
            output: 15 / 1000000, // $15 per 1M output tokens
          },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'Anthropic_logo.png',
        rank: 2,
        trainingCutoff: '2024-10-01',
        releaseDate: '2025-05-23',
        // Retired upstream by Anthropic - the dated snapshot claude-sonnet-4-20250514 no longer
        // accepts completions and returns a legacy-model error. A past deprecationDate hides it
        // from the picker; resolveDeprecatedModelId upgrades any session/agent still pinned to it.
        deprecationDate: '2026-06-01',
        description:
          "Anthropic's high-performance Claude 4 model optimized for balanced speed and capability. Excellent for coding and production workloads.",
      },
      {
        id: ChatModels.CLAUDE_4_5_SONNET,
        type: 'text',
        name: 'Claude Sonnet 4.5',
        backend: ModelBackend.Anthropic,
        contextWindow: 200000,
        max_tokens: 16384,
        can_stream: true,
        can_think: true,
        pricing: {
          200000: {
            input: 3 / 1000000, // $3 per 1M input tokens
            output: 15 / 1000000, // $15 per 1M output tokens
          },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'Anthropic_logo.png',
        rank: 2,
        trainingCutoff: '2025-07-01',
        releaseDate: '2025-09-30',
        // Anthropic retires the dated snapshot claude-sonnet-4-5-20250929 on 2026-11-30. The
        // picker hides it from that date; resolveDeprecatedModelId upgrades any session/agent
        // still pinned to it to Sonnet 5.5.
        deprecationDate: '2026-11-30',
        description:
          "Anthropic's most intelligent model in the Claude 4 family. Delivers exceptional performance across coding, analysis, and complex reasoning tasks with improved speed and efficiency. Ideal for production workloads requiring both power and reliability.",
      },
      {
        id: ChatModels.CLAUDE_4_5_HAIKU,
        type: 'text',
        name: 'Claude Haiku 4.5',
        backend: ModelBackend.Anthropic,
        contextWindow: 200000,
        max_tokens: 64000,
        can_stream: true,
        can_think: true,
        pricing: {
          200000: { input: 1 / 1_000_000, output: 5 / 1_000_000 }, // $1 / 1M Input tokens, $5 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 3,
        supportsTools: true,
        trainingCutoff: '2025-07-01',
        releaseDate: '2025-10-16',
        description: 'Claude 4.5 Haiku with Anthropic. Latest iteration with the fastest performance and reliability.',
        supportsImageVariation: false,
      },
      {
        id: ChatModels.CLAUDE_4_5_OPUS,
        type: 'text',
        name: 'Claude Opus 4.5',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 200000,
        max_tokens: 64000,
        can_stream: true,
        can_think: true,
        pricing: {
          200000: { input: 5 / 1000000, output: 25 / 1000000 }, // $5 / 1M Input tokens, $25 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 1,
        supportsTools: true,
        trainingCutoff: '2025-07-01',
        releaseDate: '2025-11-25',
        description:
          'Claude 4.5 Opus with Anthropic. Top-tier extended thinking model with excellent performance for complex reasoning, coding, and creative tasks.',
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_4_6_SONNET,
        type: 'text',
        name: 'Claude Sonnet 4.6',
        backend: ModelBackend.Anthropic,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          1_000_000: {
            input: 3 / 1000000, // $3 per 1M input tokens
            output: 15 / 1000000, // $15 per 1M output tokens
          },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'Anthropic_logo.png',
        rank: 2,
        trainingCutoff: '2025-10-01',
        releaseDate: '2026-02-19',
        description:
          "Anthropic's Claude 4.6 Sonnet model. Delivers enhanced performance across coding, analysis, and complex reasoning tasks with improved speed and efficiency.",
      },
      {
        id: ChatModels.CLAUDE_5_SONNET,
        type: 'text',
        name: 'Claude Sonnet 5',
        backend: ModelBackend.Anthropic,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        pricing: {
          1_000_000: {
            input: 2 / 1_000_000, // $2 per 1M input tokens
            output: 10 / 1_000_000, // $10 per 1M output tokens
          },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'Anthropic_logo.png',
        rank: 1, // the Opus and Fable flagships hold rank 0
        trainingCutoff: '2026-01-01',
        releaseDate: '2026-07-01',
        description:
          "Anthropic's newest Claude 5 Sonnet model. Near-Opus quality on coding and agentic work at Sonnet cost, with adaptive extended thinking and a 1M-token context window.",
      },
      {
        id: ChatModels.CLAUDE_5_5_SONNET,
        type: 'text',
        name: 'Claude Sonnet 5.5',
        backend: ModelBackend.Anthropic,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        pricing: {
          // Cache hits are 0.05x input on Sonnet 5.5, not the default 0.1x; the 5m cache write is the default 1.25x.
          1_000_000: { input: 2 / 1_000_000, output: 10 / 1_000_000, cache_read: 0.1 / 1_000_000 }, // $2 / 1M Input tokens, $10 / 1M Output tokens
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'Anthropic_logo.png',
        rank: 1, // the Opus and Fable flagships hold rank 0
        trainingCutoff: '2026-06-01',
        description:
          "Anthropic's Claude 5.5 Sonnet model. Combines speed and intelligence for coding and agentic work, with adaptive extended thinking and a 1M-token context window.",
      },
      {
        id: ChatModels.CLAUDE_4_6_OPUS,
        type: 'text',
        name: 'Claude Opus 4.6',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          1_000_000: { input: 5 / 1000000, output: 25 / 1000000 }, // $5 / 1M Input tokens, $25 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 1,
        supportsTools: true,
        trainingCutoff: '2025-08-01',
        releaseDate: '2026-02-06',
        description:
          "Anthropic's earlier flagship model. Claude 4.6 Opus delivers frontier intelligence with extended thinking, coding, and agentic capabilities.",
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_4_7_OPUS,
        type: 'text',
        name: 'Claude Opus 4.7',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        pricing: {
          1_000_000: { input: 5 / 1_000_000, output: 25 / 1_000_000 }, // $5 / 1M Input tokens, $25 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 1,
        supportsTools: true,
        trainingCutoff: '2026-01-31',
        releaseDate: '2026-04-17',
        description:
          "Anthropic's previous flagship model. Claude 4.7 Opus delivers frontier intelligence with extended thinking, coding, and agentic capabilities.",
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_4_8_OPUS,
        type: 'text',
        name: 'Claude Opus 4.8',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        pricing: {
          1_000_000: { input: 5 / 1_000_000, output: 25 / 1_000_000 }, // $5 / 1M Input tokens, $25 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 1,
        supportsTools: true,
        trainingCutoff: '2026-01-01',
        releaseDate: '2026-05-28',
        description:
          "Anthropic's previous flagship model. Claude 4.8 Opus delivers enhanced frontier intelligence with improved extended thinking, coding, and agentic capabilities over 4.7.",
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_FABLE_5,
        type: 'text',
        name: 'Claude Fable 5',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        pricing: {
          1_000_000: { input: 10 / 1_000_000, output: 50 / 1_000_000 }, // $10 / 1M Input tokens, $50 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 0,
        supportsTools: true,
        trainingCutoff: '2026-01-01',
        releaseDate: '2026-07-01',
        description:
          "Anthropic's first Fable model, built for complex, long-running asynchronous tasks. Sustains days-long agentic work and delivers notably stronger vision than prior Claude models.",
        isSlowModel: true,
        // GA as of 2026-07-01 ("Claude Fable 5 is once again available"). Previously gated
        // behind Fable/Mythos access this deployment's key lacked; access has since
        // been granted, so the model is now selectable. Its safety classifiers can return
        // stop_reason: 'refusal' on benign requests - those are routed to Opus 5 via the
        // existing fallback machinery (its seeded refusalFallback + the refusal throw below).
      },
      {
        id: ChatModels.CLAUDE_FABLE_5_1,
        type: 'text',
        name: 'Claude Fable 5.1',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        pricing: {
          // Cache hits are 0.025x input on Fable 5.1, not the default 0.1x; the 5m cache write is the default 1.25x.
          1_000_000: { input: 10 / 1_000_000, output: 50 / 1_000_000, cache_read: 0.25 / 1_000_000 }, // $10 / 1M Input tokens, $50 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 0,
        supportsTools: true,
        trainingCutoff: '2026-06-01',
        releaseDate: '2026-09-01',
        description:
          "Anthropic's previous Fable model for complex, long-running agentic work, with adaptive thinking and a 1M-token context window.",
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_FABLE_5_2,
        type: 'text',
        name: 'Claude Fable 5.2',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        pricing: {
          // Cache hits are 0.025x input on Fable 5.2, not the default 0.1x; the 5m cache write is the default 1.25x.
          1_000_000: { input: 8 / 1_000_000, output: 40 / 1_000_000, cache_read: 0.2 / 1_000_000 }, // $8 / 1M Input tokens, $40 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 0,
        supportsTools: true,
        trainingCutoff: '2026-06-01',
        releaseDate: '2026-11-09',
        description:
          "Anthropic's most capable model for demanding reasoning and long-horizon agentic work, with adaptive thinking and a 1M-token context window.",
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_5_OPUS,
        type: 'text',
        name: 'Claude Opus 5',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        pricing: {
          1_000_000: { input: 5 / 1_000_000, output: 25 / 1_000_000 }, // $5 / 1M Input tokens, $25 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 0,
        supportsTools: true,
        releaseDate: '2026-07-24',
        description:
          "Anthropic's previous flagship model. Claude 5 Opus approaches Fable 5 performance at Opus 4.8 pricing, with adaptive extended thinking, coding, and agentic capabilities.",
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_5_5_OPUS,
        type: 'text',
        name: 'Claude Opus 5.5',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        pricing: {
          // Cache hits are 0.05x input on Opus 5.5, not the default 0.1x; the 5m cache write is the default 1.25x.
          1_000_000: { input: 4 / 1_000_000, output: 20 / 1_000_000, cache_read: 0.2 / 1_000_000 }, // $4 / 1M Input tokens, $20 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 0,
        supportsTools: true,
        description:
          "Anthropic's latest flagship model. Claude 5.5 Opus delivers adaptive extended thinking, coding, and agentic capabilities at a lower price than Claude 5 Opus.",
        isSlowModel: true,
      },
      {
        id: ChatModels.CLAUDE_5_5_HAIKU,
        type: 'text',
        name: 'Claude Haiku 5.5',
        backend: ModelBackend.Anthropic,
        supportsImageVariation: false,
        contextWindow: 1_000_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        thinkingStyle: 'adaptive',
        // Priced by prompt length: a request over 100K prompt tokens pays the higher tier. Cache reads (0.1x) and
        // 5m cache writes (1.25x) match the default multipliers at both tiers.
        pricing: {
          100_000: { input: 0.1 / 1_000_000, output: 0.5 / 1_000_000 }, // $0.10 / 1M Input tokens, $0.50 / 1M Output tokens
          1_000_000: { input: 0.5 / 1_000_000, output: 2.5 / 1_000_000 }, // $0.50 / 1M Input tokens, $2.50 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'Anthropic_logo.png',
        rank: 3,
        supportsTools: true,
        releaseDate: '2026-10-07',
        description:
          "Anthropic's fastest model. Claude Haiku 5.5 targets high-volume, latency-sensitive work such as classification, extraction, routing and subagents, with adaptive thinking and a 1M-token context window.",
      },
    ];
  }

  async getModelInfo(): Promise<ModelInfo[]> {
    return this.getModelInfoList();
  }

  /**
   * The record this request is shaped from: the adapter table first, then the
   * catalog for a model the table never listed. Table-first is what keeps every
   * currently-dispatched id on exactly today's behavior.
   */
  private modelRecordFor(model: string): ModelInfo | undefined {
    return this.getModelInfoList().find(m => m.id === model) ?? this._dispatch.for(model);
  }

  /** Writes a reasoningEffort plan onto the request; true when it leaves thinking on. */
  private applyReasoningEffortPlan(apiParams: ExtendedMessageCreateParams, plan: ReasoningEffortPlan): boolean {
    switch (plan.kind) {
      case 'default':
        return false;
      case 'off':
        // The pinned SDK types predate `between_tools` (Sonnet 5.5's off switch); the API accepts it.
        apiParams.thinking = plan.thinking as { type: 'disabled' };
        return false;
      case 'adaptive':
        apiParams.thinking = plan.thinking;
        // Merged, not assigned: output_config may already carry the structured-output format.
        apiParams.output_config = { ...apiParams.output_config, ...plan.output_config };
        return true;
      case 'budget':
        apiParams.thinking = plan.thinking;
        if (plan.temperature === 'delete') delete apiParams.temperature;
        else apiParams.temperature = plan.temperature;
        delete apiParams.top_p;
        return true;
    }
  }

  /**
   * The model's request features. Catalog record first, unlike modelRecordFor: for a tabled model the
   * merged record equals the table unless an operator row overrode a flag, and that override must win.
   */
  private apiSurfaceFor(model: string): ApiSurface {
    return resolveApiSurface(
      this._dispatch.for(model) ??
        this.getModelInfoList().find(m => m.id === model) ?? { id: model, backend: ModelBackend.Anthropic }
    );
  }

  /** True when only the catalog knows this model - the adapter table does not list it. */
  private isCatalogOnly(model: string): boolean {
    return !this.getModelInfoList().some(m => m.id === model) && this._dispatch.for(model) !== undefined;
  }

  /**
   * The adaptive-thinking surface has no sampling knobs at all: Opus 4.7+,
   * Sonnet 5 and Fable 5 reject temperature, top_p and top_k outright.
   * NO_TEMPERATURE_MODELS lists the ids this build ships; for a model only the
   * catalog knows, `thinkingStyle: 'adaptive'` is the same statement in record
   * form (the two agree on every model in the table today).
   */
  private omitsSamplingParams(model: string): boolean {
    if (NO_TEMPERATURE_MODELS.has(model)) return true;
    return this.isCatalogOnly(model) && this._dispatch.for(model)?.thinkingStyle === 'adaptive';
  }

  /** claude-3-7 rejects top_k while still taking temperature and top_p. */
  private omitsTopK(model: string): boolean {
    if (model.includes('claude-3-7') || this.omitsSamplingParams(model)) return true;
    // A model only the catalog knows carries no top_k gate (supportsTopP is the
    // sampling group, Phase 5), so drop the optional knob rather than 400.
    return this.isCatalogOnly(model);
  }

  // Request a chat-based completion from the LLM.  The response is delivered
  // by calling the caller-provided `cb()`.  It may be called once if the reply
  // is delivered as a single response, or may come in chunks, if streaming, with
  // each chunk being the additional new text generated by the model.
  // Caller should await this function to ensure the completion is complete. Any
  // errors will be thrown.
  public async complete(
    model: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>,
    cb: (text: (string | null | undefined)[], completionInfo: CompletionInfo) => Promise<void>,
    toolsUsed: Array<RecordableToolUse> = []
  ): Promise<void> {
    const retrySignal = getAbortAwareRetrySignal(options, true);
    if (retrySignal && this.usesFederatedCredentials) {
      throw new Error('Abort-aware completion retries do not support federated credentials');
    }
    this.currentModel = model;
    if (options._internal?.evaluation) {
      if (options.executeTools !== false)
        throw new BadRequestError('Evaluation cannot execute client tools on the server.');
      options = { ...options, stream: false };
    }
    options = {
      temperature: 0.9,
      ...options,
    };

    // Forced tool_choice ('any'/'tool') returns 400 on these models, so a caller's forced choice
    // becomes auto + strict + an instruction, held fixed for every recursive turn of this request.
    const forcedToolChoiceSupported = this.apiSurfaceFor(model).forcedToolChoice;
    const downgradedToolChoice = forcedToolChoiceSupported
      ? undefined
      : (options._internal?.downgradedToolChoice ??
        (options.tools?.length ? downgradeForcedToolChoice(options.tool_choice) : undefined));
    if (downgradedToolChoice && !options._internal?.downgradedToolChoice) {
      this.logger.warn('[AnthropicBackend] Forced tool_choice is not supported by this model; sending auto instead', {
        model,
        toolName: downgradedToolChoice.toolName,
      });
      options = { ...options, _internal: { ...options._internal, downgradedToolChoice } };
    }

    // Tool chaining safeguard: Track and limit recursive tool calls
    const toolCallCount = options._internal?.toolCallCount ?? 0;
    const requestStartedAt = options._internal?.requestStartedAt ?? Date.now();
    if (options._internal?.requestStartedAt === undefined) {
      options = { ...options, _internal: { ...options._internal, requestStartedAt } };
    }

    // Multi-turn token accumulators. Each Anthropic API call (every recursive
    // tool round-trip) is billed independently, so we add each turn's usage
    // and emit the running total on the terminal callback. Non-terminal cb
    // calls intentionally omit usage to avoid clobbering the total via the
    // assign-not-add pattern in cliCompletions' wrappedOnChunk.
    const accumInputTokens = options._internal?.accumInputTokens ?? 0;
    const accumOutputTokens = options._internal?.accumOutputTokens ?? 0;
    const accumCacheReadTokens = options._internal?.accumCacheReadTokens ?? 0;
    const accumCacheWriteTokens = options._internal?.accumCacheWriteTokens ?? 0;
    const accumTurnUsage = options._internal?.accumTurnUsage;
    const accumReasoningTokens = options._internal?.accumReasoningTokens;

    // Running reasoning total plus this turn's count, spread-ready for a CompletionInfo.
    // Every emit site uses this so the shape can't drift between them. The two tool-loop
    // handoffs add the turn in directly, since they need the running number itself.
    const reasoningSoFar = (usage: unknown) =>
      reasoningTokensField(addReasoningTokens(accumReasoningTokens, reasoningTokensFromUsage(usage)));

    // Thrown only when the model falls back on refusal and the caller has a fallback loop to continue on.
    const throwsOnRefusal = (stopReason: string | null | undefined) =>
      stopReason === 'refusal' && !options.settleRefusal && this.apiSurfaceFor(model).refusalFallback;

    // The refusal carries what was billed: the rounds already run, plus the refused request when it
    // streamed output (a mid-stream refusal bills normally; a pre-output one depends on its category).
    const safetyRefusal = (refusedTurn: AnthropicUsage) => {
      const billedTurn = (refusedTurn?.output_tokens ?? 0) > 0 ? refusedTurn : undefined;
      const inputTokens = accumInputTokens + (billedTurn?.input_tokens ?? 0);
      const cacheReadInputTokens = accumCacheReadTokens + (billedTurn?.cache_read_input_tokens ?? 0);
      const cacheCreationInputTokens = accumCacheWriteTokens + (billedTurn?.cache_creation_input_tokens ?? 0);
      const outputTokens = accumOutputTokens + (billedTurn?.output_tokens ?? 0);
      const turnUsage = billedTurn ? appendAnthropicTurn(accumTurnUsage, billedTurn) : accumTurnUsage;
      const billed = inputTokens + cacheReadInputTokens + cacheCreationInputTokens + outputTokens > 0;
      return new SafetyRefusalError(
        model,
        billed
          ? {
              inputTokens,
              cacheReadInputTokens,
              cacheCreationInputTokens,
              ...(outputTokens > 0 ? { outputTokens } : {}),
              ...(turnUsage?.length ? { turnUsage } : {}),
            }
          : undefined
      );
    };

    // Check if we've exceeded the tool call limit (only when there are tools to execute).
    // Honor a per-request override (a surface-set, admin-tunable maxToolCalls); else the default.
    const maxToolCalls = options._internal?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    if (toolCallCount >= maxToolCalls && options.tools?.length) {
      // Log with full context for ops visibility
      const mcpTools = options.tools?.filter((t: ICompletionOptionTools) => t._isMcpTool) || [];
      const builtInTools = options.tools?.filter((t: ICompletionOptionTools) => !t._isMcpTool) || [];
      this.logger.warn(
        `⚠️ Max tool calls limit (${maxToolCalls}) reached. Disabling tools to prevent infinite loops.`,
        {
          model,
          toolCallCount,
          toolsUsedSoFar: toolsUsed.map(t => t.name),
          availableToolCount: options.tools?.length || 0,
          mcpToolCount: mcpTools.length,
          mcpToolNames: mcpTools.map((t: ICompletionOptionTools) => t.toolSchema.name).slice(0, 10),
          builtInToolCount: builtInTools.length,
          builtInToolNames: builtInTools.map((t: ICompletionOptionTools) => t.toolSchema.name).slice(0, 10),
          messageCount: messages.length,
        }
      );
      // Remove tools when limit is hit and continue, but preserve timeout settings
      // Don't increment toolCallCount so subsequent no-tool calls skip this check
      await this.complete(
        model,
        // Tools are going away, so the prompts that order the model to use one have to go with them.
        stripToolDependentMessages(messages),
        {
          ...options,
          tools: undefined,
          providerTools: undefined,
          // Reset a caller-forced tool_choice to 'auto' on recursion so it can't
          // persist past the first turn. (Tools are dropped here and tool_choice is
          // only applied when tools are present, so this is just an explicit invariant.)
          tool_choice: 'auto',
          _internal: {
            ...options._internal, // Preserve enableIdleTimeout, idleTimeoutMs
            // Keep toolCallCount at the limit - no need to increment when tools are removed
          },
        },
        cb,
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

    // Per-message cache flag: pre-process the original messages so the
    // cache_control attaches BEFORE filterRelevantMessages / sanitization runs.
    // This is the only place the original IMessage[] is still intact - once we
    // hand off to filterRelevantMessages, sanitizeMessageContent may clone the
    // message (`{ ...message, content: sanitizedContent }`), which would defeat
    // a reference-based mapping back to the original cache flag.
    const anyUserOrAssistantCacheControlled = messages.some(
      m => m.cache === true && (m.role === 'user' || m.role === 'assistant')
    );
    const anySystemCacheControlled = messages.some(
      m => m.cache === true && m.role === 'system' && !isToolChangeMessage(m)
    );
    const anyMessageCacheControlled = anyUserOrAssistantCacheControlled || anySystemCacheControlled;
    const flagCacheControl = ephemeralCacheControl(options.cacheStrategy?.cacheTTL);
    // A tool round reads the newest flagged message the first call wrote; older flags (a lookback
    // breakpoint) are spent and would take the slot this round's end-of-array anchor needs.
    const newestFlagged = toolCallCount > 0 ? messages.findLastIndex(m => m.cache === true && m.role !== 'system') : -1;

    const cacheStampedMessages: IMessage[] = anyUserOrAssistantCacheControlled
      ? messages.map((m, index) => {
          if (m.cache !== true || m.role === 'system' || index < newestFlagged) return m;
          const content = m.content;
          if (typeof content === 'string') {
            return {
              ...m,
              content: [
                { type: 'text', text: content, cache_control: flagCacheControl },
              ] as unknown as IMessage['content'],
            };
          }
          if (Array.isArray(content) && content.length > 0) {
            const cloned = content.map((b, i) =>
              i === content.length - 1
                ? ({
                    ...(b as unknown as Record<string, unknown>),
                    cache_control: flagCacheControl,
                  } as unknown as typeof b)
                : b
            );
            return { ...m, content: cloned as IMessage['content'] };
          }
          return m;
        })
      : messages;

    // Build the system parameter. When any system message has `cache: true`,
    // emit Anthropic's array-of-blocks form so we can attach cache_control to
    // the cached block (Anthropic's API accepts either string or array). We
    // append the model-identity reminder as a separate uncached block to keep
    // the cached prefix stable across requests (otherwise the suffix would
    // bust the cache key on every model identifier change).
    // Omitted for a bare completion (API promptMode raw) or while current_model_details is on the
    // request (see shouldOmitIdentityReminder) - with no system messages left either, the request
    // then carries no system at all.
    const identityReminder = shouldOmitIdentityReminder(options)
      ? null
      : buildIdentityReminder(options.modelIdentityId ?? model, options.modelDisplayName);
    type SystemBlock = { type: 'text'; text: string; cache_control?: ReturnType<typeof ephemeralCacheControl> };
    let system: string | SystemBlock[] | undefined;
    if (anySystemCacheControlled) {
      const systemMessages = messages.filter(m => m.role === 'system' && !isToolChangeMessage(m));
      const blocks: SystemBlock[] = [];
      for (const sm of systemMessages) {
        const text = systemContentToText(sm.content);
        // Anthropic rejects a text block with no non-whitespace content, and the public
        // completions API accepts an unvalidated `content` array alongside `cache: true`
        // (CompletionMessageSchema), so an empty one is reachable rather than theoretical.
        if (text.trim() === '') continue;
        if (sm.cache === true) {
          blocks.push({ type: 'text', text, cache_control: flagCacheControl });
        } else {
          blocks.push({ type: 'text', text });
        }
      }
      if (identityReminder) {
        blocks.push({ type: 'text', text: identityReminder });
      }
      system = blocks.length > 0 ? blocks : undefined;
    } else {
      const joined = this.consolidateSystemMessages(messages);
      const text = identityReminder ? appendIdentityReminder(joined ?? '', identityReminder) : joined;
      system = text || undefined;
    }

    // Ensure tool_use/tool_result pairing integrity after filterRelevantMessages.
    // filterRelevantMessages can break pairs by merging consecutive same-role messages
    // or removing messages via sanitizeMessageContent. This is a defense-in-depth
    // measure alongside the integrity check in buildAndSortMessages.
    // `normalizeToolUseInputs` runs last so it also covers blocks the pairing pass rebuilt. It is a
    // no-op unless a message lost its `input: {}` in serialization - see the helper for why that
    // happens and why a miss is a hard 400 rather than a degraded reply.
    let filteredMessages = normalizeToolUseInputs(
      ensureToolPairingIntegrity(this.filterRelevantMessages(cacheStampedMessages), this.logger),
      this.logger
    );

    // Pre-API diagnostic: count tool blocks before sending
    const countToolBlocks = (msgs: IMessage[]) => {
      let useCount = 0;
      let resultCount = 0;
      let serverCount = 0;
      for (const msg of msgs) {
        if (!Array.isArray(msg.content)) continue;
        for (const b of msg.content as Array<{ type?: string }>) {
          if (b.type === 'tool_use') useCount++;
          if (b.type === 'tool_result') resultCount++;
          if (isProviderBlock(b)) serverCount++;
        }
      }
      return { useCount, resultCount, serverCount };
    };

    const initialToolBlockCounts = countToolBlocks(filteredMessages);
    let { useCount: toolUseCount, resultCount: toolResultCount } = initialToolBlockCounts;
    const serverBlockCount = initialToolBlockCounts.serverCount;

    if (toolUseCount > 0 || toolResultCount > 0 || serverBlockCount > 0) {
      this.logger.debug(
        `[Pre-API #6181] Sending ${filteredMessages.length} messages with ${toolUseCount} tool_use and ${toolResultCount} tool_result blocks`
      );
      // A replayed history turn (utils.ts Priority 2) can carry perfectly-paired tool blocks from
      // a PRIOR turn that had tools, even when THIS turn offers none (e.g. toolMode switched off
      // between turns) - Anthropic rejects any tool_use/tool_result block when `tools` is absent
      // from the request regardless of pairing, and a balanced count means the mismatch repair
      // below never fires. Strip proactively instead of relying on the post-400 retry in the
      // completion loop's isToolPairingError net (services/src/llm/llmErrorPredicates.ts) to
      // recover a request we can predict fails.
      if (!options.tools?.length) {
        this.logger.warn(
          `[Pre-API #6181] Tool blocks present (tool_use: ${toolUseCount}, tool_result: ${toolResultCount}, server: ${serverBlockCount}) but no tools offered this turn. Stripping all tool blocks.`
        );
        filteredMessages = stripAllToolBlocks(filteredMessages, this.logger);
        ({ useCount: toolUseCount, resultCount: toolResultCount } = countToolBlocks(filteredMessages));
      } else if (toolUseCount !== toolResultCount) {
        this.logger.warn(
          `[Pre-API #6181] Tool block mismatch! tool_use: ${toolUseCount}, tool_result: ${toolResultCount}. Attempting auto-repair...`
        );

        filteredMessages = ensureToolPairingIntegrity(filteredMessages, this.logger);
        ({ useCount: toolUseCount, resultCount: toolResultCount } = countToolBlocks(filteredMessages));

        if (toolUseCount !== toolResultCount) {
          // Last resort: strip all tool blocks to prevent API error
          this.logger.warn(
            `[Pre-API #6181] Auto-repair insufficient (tool_use: ${toolUseCount}, tool_result: ${toolResultCount}). Stripping all tool blocks.`
          );
          filteredMessages = stripAllToolBlocks(filteredMessages, this.logger);
        }
      }
    }

    if (!filteredMessages.some(message => message.role === 'user' || message.role === 'assistant')) {
      throw new EmptyConversationError();
    }

    // Resolved here rather than at the thinking block below, because max_tokens needs it:
    // an adaptive model reasons inside max_tokens on EVERY turn, not only when a caller
    // explicitly enables thinking, so a flat fallback starved every in-process caller that
    // names no budget (agent mode, subagents) and truncated the visible answer.
    const currentModelInfo = this.modelRecordFor(model);
    const hasCallerTools = !!options.tools?.length || !!options.providerTools?.length;

    const apiParams: ExtendedMessageCreateParams = {
      model,
      // Non-reasoning models keep the historical 4096 exactly; only models that spend
      // reasoning inside the output budget are sized up. Safe against the SDK's
      // non-streaming duration limit because the ANTHROPIC_NONSTREAMING_MAX_TOKENS clamp
      // below still applies to the resolved value.
      max_tokens: currentModelInfo
        ? resolveOutputMaxTokens({
            requested: options.maxTokens,
            fallback: DEFAULT_ANTHROPIC_MAX_TOKENS,
            modelInfo: currentModelInfo,
            // Passed through as-is, matching cliCompletions: the declared `number` type is a
            // claim about catalog data, not a guarantee, and resolveOutputMaxTokens absorbs
            // both an absent cap and a merely derived one, so neither call site has to
            // invent its own fallback.
            modelMaxOutputTokens: currentModelInfo.max_tokens,
          })
        : (options.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS),
      messages: filteredMessages.map(m => ({
        // Only a tool change message keeps the system role (filterRelevantMessages drops the rest); the
        // SDK's role type predates mid-conversation system messages.
        role: (m.role === 'user' ? 'user' : m.role === 'system' ? 'system' : 'assistant') as 'user' | 'assistant',
        // Per-message cache stamping happened in `cacheStampedMessages` above; the
        // cache_control survives both sanitization and this translation because it's
        // part of the content blocks.
        content: toAnthropicContent(m.content, this.logger),
      })),
      // Claude 4.7 Opus does not accept temperature at all
      ...(this.omitsSamplingParams(model) ? {} : { temperature: options.temperature }),
      // top_p and temperature together is not supported for claude-4-5-sonnet and claude-opus-4-1, use temp only
      ...(TEMPERATURE_ONLY_MODELS.includes(model as ChatModels) || this.omitsSamplingParams(model)
        ? {}
        : { top_p: options.topP }),
      stop_sequences: options.stop_sequences,
      stream: options.stream,
      // Cast: SDK's `system` accepts both string and array-of-blocks; TS narrows
      // to one or the other depending on input type, so widen here.
      system: system as ExtendedMessageCreateParams['system'],
      ...(this.omitsTopK(model) ? {} : { top_k: options.topK }),
      ...(hasCallerTools ? { tools: this.formatTools(options.tools, options.providerTools) } : {}),
      // Attribute the request to the end user (opaque, non-PII) so Anthropic can
      // scope abuse enforcement to them instead of the shared platform key.
      // Applies to both the streaming and non-streaming messages.create() calls
      // below, which share this apiParams object.
      ...(this._endUserId ? { metadata: { user_id: this._endUserId } } : {}),
    };

    // Structured output via tool_use synthesis.
    // When response_format=json_schema is set, synthesize a single tool from
    // the schema and force tool_choice to that tool. The model then returns the
    // JSON object as the tool's `input` - guaranteed to match the schema.
    // Skip if the caller is already using their own tools (let those take
    // precedence; mixing forced-tool with executable tools can deadlock).
    const responseFormat = options.responseFormat;
    const wantsJsonSchema = responseFormat?.type === 'json_schema' && !hasCallerTools;
    // Structured outputs close every object, so a schema that explicitly keeps one open skips them for the
    // unconstrained forced tool, or the prompt on a model without forced tool use, where extra keys come through.
    const schemaDeclaresOpenObject =
      responseFormat?.type === 'json_schema' && declaresOpenObject(responseFormat.json_schema.schema);
    // A caller's `strict: false` keeps the schema off native structured outputs and the strict tool alike.
    const callerOptsOutOfStrict = responseFormat?.type === 'json_schema' && responseFormat.json_schema.strict === false;
    // The forced tool cannot run alongside thinking, so a caller's own request for adaptive thinking
    // (not a route default, and not `none`) moves json_schema to native structured outputs.
    const callerWantsThinking =
      options.explicitReasoning === true &&
      !schemaDeclaresOpenObject &&
      !callerOptsOutOfStrict &&
      currentModelInfo?.can_think === true &&
      supportsAnthropicEffort(model, currentModelInfo) &&
      (options.thinking?.enabled === true ||
        (options.reasoningEffort !== undefined &&
          options.reasoningEffort !== 'none' &&
          planReasoningEffort(model, currentModelInfo, options.reasoningEffort, apiParams.max_tokens).kind ===
            'adaptive'));
    const wantsNativeFormat = wantsJsonSchema && (!forcedToolChoiceSupported || callerWantsThinking);
    // Native structured outputs replace the synthesized tool unless a document asks for citations (that
    // pairing is a 400), the schema declares an open object, or it is one structured outputs reject. Then a
    // model with forced tool use keeps the tool, and one without puts the schema in the prompt.
    const citationsBlockFormat = wantsNativeFormat && hasCitationsEnabled(apiParams.messages);
    const nativeFormat =
      wantsNativeFormat &&
      !citationsBlockFormat &&
      !callerOptsOutOfStrict &&
      !schemaDeclaresOpenObject &&
      responseFormat.type === 'json_schema'
        ? buildStructuredOutputFormat(responseFormat.json_schema.schema)
        : null;
    const usingResponseFormatNative = nativeFormat !== null;
    const usingResponseFormatToolUse = wantsJsonSchema && forcedToolChoiceSupported && !usingResponseFormatNative;
    const usingResponseFormatPrompt = wantsJsonSchema && !forcedToolChoiceSupported && !usingResponseFormatNative;
    // Caller thinking moved this request off the forced tool; its max_tokens is kept as sent.
    const thinkingMovedFormatNative = usingResponseFormatNative && forcedToolChoiceSupported;
    if (responseFormat) {
      this.logger.info(
        `[AnthropicBackend] response_format received: type=${responseFormat.type}, synthesizingToolUse=${usingResponseFormatToolUse}, nativeFormat=${usingResponseFormatNative}, callerTools=${options.tools?.length ?? 0}`
      );
    }
    if (usingResponseFormatPrompt && !citationsBlockFormat && !callerOptsOutOfStrict) {
      this.logger.warn(
        '[AnthropicBackend] json_schema not expressible as structured outputs; using prompt instruction',
        {
          model,
        }
      );
    }
    if (nativeFormat) {
      apiParams.output_config = { format: nativeFormat };
    }
    const schemaInstruction =
      usingResponseFormatPrompt && responseFormat ? buildJsonSchemaInstruction(responseFormat) : null;
    if (schemaInstruction) {
      apiParams.system = appendSystemText(apiParams.system, schemaInstruction);
    }
    if (usingResponseFormatToolUse && responseFormat.type === 'json_schema') {
      // Unconstrained, the model can emit a nested object as a JSON string. Strict mode needs the
      // closed structured-outputs form of the schema; one that has none, that declares an open
      // object, or whose caller set `strict: false`, goes as-is, unconstrained.
      const strictFormat =
        schemaDeclaresOpenObject || callerOptsOutOfStrict
          ? null
          : buildStructuredOutputFormat(responseFormat.json_schema.schema);
      const schemaTool: Tool = {
        name: responseFormat.json_schema.name,
        ...(responseFormat.json_schema.description ? { description: responseFormat.json_schema.description } : {}),
        input_schema: (strictFormat?.schema ?? responseFormat.json_schema.schema) as Tool.InputSchema,
        ...(strictFormat ? { strict: true } : {}),
      };
      apiParams.tools = [schemaTool];
      apiParams.tool_choice = {
        type: 'tool',
        name: responseFormat.json_schema.name,
        disable_parallel_tool_use: true,
      };
    }

    if (hasCallerTools) {
      apiParams.tools = this.formatTools(options.tools, options.providerTools);

      if (downgradedToolChoice) {
        apiParams.tool_choice = { type: 'auto' };
        const { toolName } = downgradedToolChoice;
        const namedTool = options.tools?.find(tool => tool.toolSchema.name === toolName);
        if (toolName && namedTool?.toolSchema.strict !== false) {
          apiParams.tools = markToolStrict(apiParams.tools, toolName);
        }
        apiParams.system = appendSystemText(apiParams.system, buildToolUseInstruction(downgradedToolChoice));
      } else if (options.tool_choice) {
        // Add tool_choice if specified (convert from OpenAI format to Anthropic format)
        if (options.tool_choice === 'auto') {
          apiParams.tool_choice = { type: 'auto' };
        } else if (options.tool_choice === 'required') {
          apiParams.tool_choice = { type: 'any' };
        } else if (typeof options.tool_choice === 'object' && options.tool_choice.function?.name) {
          apiParams.tool_choice = { type: 'tool', name: options.tool_choice.function.name };
        }
      }
    }

    // Per-request headers for the Anthropic SDK. Passed as the second
    // arg to messages.create() - body params (`apiParams`) cannot carry
    // headers. Prompt caching is GA so the beta header is no longer required
    // by current models, but we still send it; it's harmless on the wire
    // if Anthropic ignores unknown betas.
    const betaHeader = anthropicBetaHeader([
      anyMessageCacheControlled && PROMPT_CACHING_BETA,
      filteredMessages.some(isToolChangeMessage) && TOOL_CHANGES_BETA,
    ]);
    const requestExtraHeaders: Record<string, string> | undefined = betaHeader
      ? { 'anthropic-beta': betaHeader }
      : undefined;

    // Add thinking parameters for models that support it. A catalog-only model
    // brings its own record, so a new Claude gets the right thinking shape
    // (buildThinkingParams reads thinkingStyle) instead of none at all.
    // `currentModelInfo` is resolved above, where max_tokens needs it too.
    // A history handed in mid tool turn by a fallback hop off another provider carries no signed
    // thinking block, and the API rejects thinking on a tool turn whose assistant message does not
    // open with one. Checked on the first round only, then carried: a round run without thinking
    // pushes no thinking block either, but an own round where adaptive thinking chose not to think
    // must keep thinking on.
    const continuesForeignToolTurn =
      options._internal?.thinkingSuppressed === true ||
      (toolCallCount === 0 && continuesToolTurnWithoutThinking(filteredMessages));
    if (continuesForeignToolTurn && !options._internal?.thinkingSuppressed) {
      options = { ...options, _internal: { ...options._internal, thinkingSuppressed: true } };
      if (currentModelInfo?.can_think) {
        this.logger.warn('[AnthropicBackend] Thinking skipped: history continues a tool turn with no thinking block', {
          model,
        });
      }
    }
    if (currentModelInfo?.can_think && !continuesForeignToolTurn) {
      // questMaster / thinking are Anthropic-specific extras layered onto the generic
      // completion options; view them through a typed lens rather than `any`.
      const thinkingOptions = options as Partial<ICompletionOptions> & {
        questMaster?: boolean;
        thinking?: { enabled?: boolean; budget_tokens?: number };
      };
      const isQuestMaster = thinkingOptions.questMaster === true;
      // The API rejects thinking alongside a forced tool_choice, so a caller forcing one keeps
      // no complexity default; an explicit reasoningEffort or thinking off still goes through the plan below.
      const forcedToolChoice = apiParams.tool_choice?.type === 'any' || apiParams.tool_choice?.type === 'tool';
      const reasoningEffort =
        options.reasoningEffort ??
        (thinkingTurnedOff(model, currentModelInfo, thinkingOptions.thinking)
          ? 'none'
          : forcedToolChoice
            ? undefined
            : effortForComplexity(model, currentModelInfo, options.complexity));
      // The forced response_format tool cannot run alongside thinking, so an explicit request falls
      // through to the reasoningEffort plan below, which only keeps the off switch there.
      const userThinkingEnabled = thinkingOptions.thinking?.enabled === true && !usingResponseFormatToolUse;

      if (userThinkingEnabled || isQuestMaster) {
        // Determine budget and effort based on context
        const budgetTokens = isQuestMaster
          ? Math.min(Math.floor((options.maxTokens ?? 8192) * 0.25), 4096)
          : (thinkingOptions.thinking?.budget_tokens ?? 16000);
        const effort = resolveAnthropicEffort({
          model,
          questMaster: isQuestMaster,
          anthropicEffort: options.anthropicEffort,
          reasoningEffort: options.reasoningEffort,
        });

        const result = buildThinkingParams(model, currentModelInfo, budgetTokens, apiParams.max_tokens ?? 4096, effort);

        // Apply thinking config
        apiParams.thinking = result.thinkingConfig.thinking;
        if ('output_config' in result.thinkingConfig && result.thinkingConfig.output_config) {
          // Merged, not assigned: output_config may already carry the structured-output format.
          apiParams.output_config = { ...apiParams.output_config, ...result.thinkingConfig.output_config };
        }
        if (!thinkingMovedFormatNative) apiParams.max_tokens = result.maxTokens;

        // Apply temperature/top_p constraints
        if (result.temperature === 'delete') {
          delete apiParams.temperature;
        } else {
          apiParams.temperature = result.temperature;
        }
        delete apiParams.top_p;

        this.isThinkingEnabled = true;

        this.logger.debug(
          `[AnthropicBackend] ${isQuestMaster ? 'QuestMaster' : 'User'} thinking enabled (${currentModelInfo.thinkingStyle ?? 'legacy'}): max_tokens=${apiParams.max_tokens}, effort=${effort}`
        );
      } else if (reasoningEffort) {
        const requested = planReasoningEffort(
          model,
          currentModelInfo,
          reasoningEffort,
          apiParams.max_tokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS
        );
        // The synthesized response_format tool is forced via tool_choice, which the API rejects
        // alongside thinking - so only the off switch survives there. Native structured outputs
        // carry the format in output_config and keep any level.
        const plan: ReasoningEffortPlan =
          usingResponseFormatToolUse && (requested.kind === 'adaptive' || requested.kind === 'budget')
            ? { kind: 'default' }
            : requested;
        this.isThinkingEnabled = this.applyReasoningEffortPlan(apiParams, plan);
        this.logger.debug(
          `[AnthropicBackend] reasoningEffort=${reasoningEffort} -> ${plan.kind}: max_tokens=${apiParams.max_tokens}`
        );
      } else {
        this.isThinkingEnabled = false;
      }
    } else {
      this.isThinkingEnabled = false;
    }

    // Apply prompt caching if enabled
    const cacheStrategy = options.cacheStrategy;
    // The caller flags its own mid-history breakpoint on the message ahead of the current turn and
    // turns this anchor off, because on the FIRST call the end of the array is that volatile turn.
    // A tool round appends the previous round's tool_use/tool_result instead, which the next round
    // re-sends verbatim - so the end of the array is history again and is worth anchoring.
    const roundCacheStrategy =
      toolCallCount > 0 && cacheStrategy ? { ...cacheStrategy, cacheConversationHistory: true } : cacheStrategy;
    if (roundCacheStrategy?.enableCaching) {
      const adapter = getCachingAdapter(ModelBackend.Anthropic);
      const cachedParams = adapter.applyCaching(
        apiParams as unknown as Record<string, unknown>,
        roundCacheStrategy,
        this.logger
      );
      Object.assign(apiParams, cachedParams);

      this.logger.debug('[Anthropic] Applying cache control', {
        cacheSystemPrompt: roundCacheStrategy.cacheSystemPrompt,
        cacheTools: roundCacheStrategy.cacheTools,
        cacheHistory: roundCacheStrategy.cacheConversationHistory,
        cacheTTL: roundCacheStrategy.cacheTTL,
      });
    }
    Object.assign(apiParams, capCacheControlMarkers(apiParams as unknown as Record<string, unknown>, this.logger));

    // The SDK refuses a non-streaming request whose max_tokens implies it could run
    // past its 10-minute ceiling, throwing before any HTTP call is made (see
    // Anthropic.calculateNonstreamingTimeout: 60min * max_tokens / 128000 > 10min).
    // Clamping is strictly better than the alternative, which is not a shorter answer
    // but no answer at all. Reachable from any caller that pairs a large budget with
    // stream:false - notably an adaptive model, where both the no-budget default and
    // buildThinkingParams size max_tokens at ADAPTIVE_THINKING_MAX_TOKENS_FLOOR (64K).
    if (!options.stream && apiParams.max_tokens > ANTHROPIC_NONSTREAMING_MAX_TOKENS) {
      this.logger.warn(
        `[AnthropicBackend] max_tokens ${apiParams.max_tokens} exceeds the non-streaming ceiling; clamping to ${ANTHROPIC_NONSTREAMING_MAX_TOKENS}. Stream this request to use the full budget.`,
        { model }
      );
      apiParams.max_tokens = ANTHROPIC_NONSTREAMING_MAX_TOKENS;

      // A legacy thinking budget is spent inside max_tokens, so lowering the ceiling has
      // to bring the budget down with it. Keyed on the headroom rather than on max_tokens
      // itself: a budget merely below the ceiling (20_999 against 21_000) satisfies the
      // API yet leaves a single token for the visible answer, which is the same empty
      // reply this whole clamp exists to avoid. The ceiling keeps the result well above
      // Anthropic's 1024 minimum budget.
      const maxThinkingBudget = apiParams.max_tokens - THINKING_ANSWER_HEADROOM_TOKENS;
      const thinking = apiParams.thinking;
      if (thinking?.type === 'enabled' && thinking.budget_tokens > maxThinkingBudget) {
        thinking.budget_tokens = maxThinkingBudget;
      }
    }
    // A tool turn with no thinking block to resume must stay thinking-free, including a later round
    // whose ceiling only now binds after an earlier round replayed a bare tool_use.
    const thinksByDefault =
      currentModelInfo !== undefined &&
      !continuesForeignToolTurn &&
      !continuesToolTurnWithoutThinking(filteredMessages) &&
      isAdaptiveThinkingByDefault(model, currentModelInfo);
    if (applyAnthropicOutputCeiling(apiParams, options.outputTokenCeiling, thinksByDefault)) {
      this.isThinkingEnabled = true;
    }

    // Set once the provider accepts this round's request; only an error before that can be a schema rejection.
    let requestAccepted = false;

    // Setup the actual API call with API-specific options
    try {
      const func: { name?: string; id?: string; parameters?: string }[] = [];
      // Set when the degeneration guard aborts this turn's stream. Declared HERE,
      // outside the streaming promise, because the tool-execution branch below is
      // what must honour it: a turn that had already collected a tool call before
      // degenerating would otherwise execute those tools and recurse, so the run
      // would continue after the abort - overwriting the stop reason and replaying
      // stale assistant content. The in-promise `degenerateVerdict` is invisible
      // from there.
      let degeneratedThisTurn = false;
      // Same reasoning as degeneratedThisTurn: tool calls collected from a stream that
      // ended before message_stop may have half-written arguments and must not run.
      let streamEndedEarlyThisTurn = false;
      // Per-round timing for logToolRound; read after the stream promise settles.
      let roundStart = Date.now();
      let firstChunkAt: number | null = null;
      let modelDoneAt = roundStart;
      let roundStopReason: string | null = null;
      // Capture per-turn token usage so the post-stream tool-recursion site
      // can carry it forward as accumulated multi-turn billable usage.
      // Populated from the message_delta event inside the streaming Promise.
      let streamingTurnUsage:
        | {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
            cache_creation?: NonNullable<AnthropicUsage>['cache_creation'];
          }
        | undefined;
      // Chars this call streamed (text, thinking, tool arguments), read from the catch block too.
      let streamedOutputChars = 0;
      // A call stopped or aborted before message_delta (the only event carrying output_tokens) has
      // no output count, though the provider billed what it streamed. Estimated only on call 2+:
      // on a first call ChatCompletionProcess falls back to its tokenizer estimate of the whole
      // reply, and cliCompletions applies the same char estimate itself.
      const withAbortedOutputEstimate = (usage: AnthropicUsage): AnthropicUsage =>
        usage?.output_tokens || !accumTurnUsage?.length || streamedOutputChars === 0
          ? usage
          : { ...usage, output_tokens: estimateStreamedOutputTokens(streamedOutputChars, model) };
      // This round's answer text, for shouldEndTurnAfterTools.
      let streamedRoundText = '';
      if (options.stream) {
        // Promise wrapper around the stream API
        await new Promise<void>((resolve, reject) => {
          // Request-level timeout: Abort if the API call itself hangs before streaming starts
          // This catches hangs that occur before any SSE events are received
          // Feature flag controlled via options._internal.enableRequestTimeout
          const enableRequestTimeout = options._internal?.enableRequestTimeout ?? false;
          const requestAbortController = new AbortController();
          let requestTimeout: ReturnType<typeof setTimeout> | undefined;
          const requestTimeoutMs = currentModelInfo?.isSlowModel ? SLOW_MODEL_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;

          if (enableRequestTimeout) {
            requestTimeout = setTimeout(() => {
              // WARN, not error: this is an expected, recoverable timeout (the user
              // gets a friendly "try again" reply) - logging at error severity trips
              // the CloudWatch ERROR->LiveOps/Slack alerting and pages on benign aborts.
              // The emitIdleTimeoutMetric below still tracks the trend.
              this.logger.warn('[AnthropicBackend] Request timeout - API call did not start streaming', {
                model,
                toolCount: options.tools?.length || 0,
                mcpToolCount: options.tools?.filter(t => (t as { _isMcpTool?: boolean })._isMcpTool).length || 0,
                timeoutMs: requestTimeoutMs,
              });
              // Fire and forget metric emission
              this.emitIdleTimeoutMetric(model, options.tools?.length || 0, 0).catch(() => {});
              requestAbortController.abort();
            }, requestTimeoutMs);
          }

          // Combine abort signals: user-provided signal + request timeout signal (if enabled)
          const combinedSignal = enableRequestTimeout
            ? options.abortSignal
              ? AbortSignal.any([options.abortSignal, requestAbortController.signal])
              : requestAbortController.signal
            : options.abortSignal;

          // Track idle timeout state at a scope accessible to catch block
          let isIdleTimeout = false;
          let idleTimeoutMsForError = 0; // Store for error message
          let idleTimeoutKind: LlmStreamTimeoutKind = 'stream_idle';
          let idleTimeoutKeepalive = false;
          // The provider billed the prompt once message_start arrived, so the rejection carries it.
          const streamTimeoutError = () => {
            const turnUsage = accumTurnUsage?.length
              ? streamingTurnUsage
                ? appendAnthropicTurn(accumTurnUsage, { ...streamingTurnUsage, output_tokens: 0 })
                : accumTurnUsage
              : undefined;
            const usage = {
              inputTokens: accumInputTokens + (streamingTurnUsage?.input_tokens ?? 0),
              cacheReadInputTokens: accumCacheReadTokens + (streamingTurnUsage?.cache_read_input_tokens ?? 0),
              cacheCreationInputTokens: accumCacheWriteTokens + (streamingTurnUsage?.cache_creation_input_tokens ?? 0),
              ...(accumOutputTokens > 0 ? { outputTokens: accumOutputTokens } : {}),
              ...(turnUsage ? { turnUsage } : {}),
            };
            const hasUsage =
              usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens + accumOutputTokens > 0;
            return createAnthropicStreamTimeoutError(idleTimeoutKind, idleTimeoutMsForError, {
              keepalive: idleTimeoutKeepalive,
              usage: hasUsage ? usage : undefined,
            });
          };

          // Degeneration state, also read from the catch block. The idle timer
          // cannot cover this case - it resets on every stream event, and a
          // repetition loop emits events continuously - so a stream that has
          // stopped making progress would otherwise run to the token ceiling.
          let degenerateVerdict: DegenerateStreamVerdict | undefined;

          (async () => {
            // Acquire a semaphore slot before the API call, released in the finally
            // below once the stream is fully consumed (or on any error), so the slot
            // reflects the real Anthropic connection lifetime. Scheduled fairly per
            // tenant (keyed on the hashed end-user id) and abortable: the acquire lives
            // INSIDE the try so an abort while waiting for a slot flows through the same
            // benign-abort handling as an abort during the call, and a waiter that
            // aborts leaves the queue instead of consuming a slot it can no longer use.
            let release: SlotRelease | undefined;
            try {
              const slotRequestedAt = Date.now();
              release = await acquireSlot({ tenantKey: this._tenantKey, signal: combinedSignal });
              options._internal?.turnTelemetry?.onSemaphoreWait(Date.now() - slotRequestedAt);
              // After the slot, so a long queue wait cannot age the token past the SDK's refresh.
              const client = await this.clientForNextRequest(combinedSignal);
              // Diagnostic logging: Capture payload size to help debug hanging issues
              const payloadForSize = { ...apiParams, stream: true };
              const payloadSizeBytes = Buffer.byteLength(JSON.stringify(payloadForSize), 'utf8');
              const toolsSizeBytes = apiParams.tools ? Buffer.byteLength(JSON.stringify(apiParams.tools), 'utf8') : 0;
              const messagesSizeBytes = apiParams.messages
                ? Buffer.byteLength(JSON.stringify(apiParams.messages), 'utf8')
                : 0;

              this.logger.info('[AnthropicBackend] API request payload diagnostics', {
                model,
                totalPayloadSizeKB: Math.round(payloadSizeBytes / 1024),
                toolsSizeKB: Math.round(toolsSizeBytes / 1024),
                messagesSizeKB: Math.round(messagesSizeBytes / 1024),
                toolCount: apiParams.tools?.length || 0,
                messageCount: apiParams.messages?.length || 0,
                mcpToolCount: options.tools?.filter((t: ICompletionOptionTools) => t._isMcpTool).length || 0,
                hasThinking: !!apiParams.thinking,
                thinkingType: apiParams.thinking?.type,
                thinkingBudget: apiParams.thinking?.type === 'enabled' ? apiParams.thinking.budget_tokens : undefined,
              });

              roundStart = Date.now();
              // Wrap with retry for transient network errors (TLS abort, fetch terminated)
              // Bound once the idle timer exists below; body bytes arriving before then are covered
              // by the request timeout.
              let onStreamBytes = () => {};
              const stream = await withRetry(
                () =>
                  openObservedMessageStream(
                    client,
                    { ...apiParams, stream: true },
                    {
                      signal: combinedSignal,
                      ...(requestExtraHeaders ? { headers: requestExtraHeaders } : {}),
                    },
                    () => onStreamBytes()
                  ),
                {
                  maxRetries: 3,
                  initialDelayMs: 500,
                  maxDelayMs: 10000,
                  jitterFactor: 0.25,
                  isRetryable: err => isRetryableError(err) && !isUserInitiatedAbort(err, options.abortSignal),
                  logger: this.logger,
                  abortSignal: combinedSignal,
                  onRetry: ({ error, delayMs }) => options._internal?.turnTelemetry?.onRetry({ error, delayMs, model }),
                }
              ).then(r => r.result);
              requestAccepted = true;

              // Clear request timeout once stream is created (connection established)
              if (requestTimeout) clearTimeout(requestTimeout);

              let isInThinkingBlock = false;
              // The open marker waits for the first reasoning text: a model whose thinking display
              // is omitted streams a block with only a signature, which would otherwise persist
              // as a bare `<think></think>` reply slot.
              let thinkMarkerOpened = false;
              let thinkingBlockIndex = 0;
              // The SDK iterator returns normally, without throwing, both on abort and when
              // the HTTP body ends early, so message_stop is the only proof of a finished turn.
              let sawMessageStop = false;
              const reasoningEscaper = createThinkMarkerEscaper();
              // Collect all content blocks for preservation (thinking, text, tool_use)
              const collectedContent: Record<string, unknown>[] = [];
              // Capture usage info from message_delta event for cache stats
              let usageInfo: Record<string, unknown> | undefined;
              // Capture the API's stop_reason from message_delta. 'max_tokens' means
              // the response was truncated against the token ceiling - surfaced
              // to the caller so truncated artifacts can be flagged and recovered.
              let stopReason: string | undefined;
              // Indices of synthesized response_format tool blocks.
              // input_json_delta events on these indices stream as text content
              // rather than being collected as a tool call.
              const responseFormatToolIndices = new Set<number>();
              // Raw input JSON of each server_tool_use block, by content-block index.
              const serverToolInputJson = new Map<number, string>();

              // Degeneration guard: watches emitted text for a stream that has
              // stopped making progress and is just repeating itself. Aborts the
              // same way the idle timeout does, but the abort path RESOLVES with
              // the clean prefix rather than rejecting - the useful part of the
              // answer is normally written before the loop starts, and throwing
              // it away would be a worse outcome than a short reply.
              const degenerateGuard = createDegenerateStreamGuard(options._internal?.degenerateStreamGuard);

              /** Feed emitted text to the guard; abort the stream on the first verdict. */
              const checkDegenerate = (emitted: string | undefined) => {
                if (!emitted || degenerateVerdict) return;
                const verdict = degenerateGuard.push(emitted);
                if (!verdict) return;
                degenerateVerdict = verdict;
                degeneratedThisTurn = true;
                // WARN, not error: this is a benign, handled abort that returns
                // partial content - error severity would page LiveOps.
                this.logger.warn('[AnthropicBackend] Stream aborted - output degenerated into repetition', {
                  model,
                  periodChars: verdict.periodChars,
                  repeats: verdict.repeats,
                  runChars: verdict.runChars,
                  charsBeforeAbort: verdict.totalChars,
                  unit: verdict.unit,
                });
                (stream as { controller?: AbortController }).controller?.abort?.();
              };

              // Idle timeout setup for detecting streaming hangs
              // Feature flag controlled via options._internal.enableIdleTimeout
              const enableIdleTimeout = options._internal?.enableIdleTimeout ?? false;
              const configuredIdleTimeoutMs = options._internal?.idleTimeoutMs;
              // A model that thinks unasked reasons on every turn unless thinking is explicitly
              // disabled, and that thinking can stream nothing for long stretches, so it needs the
              // thinking budget even when the caller never enabled thinking.
              const mayThinkSilently =
                !!currentModelInfo &&
                isAdaptiveThinkingByDefault(model, currentModelInfo) &&
                apiParams.thinking?.type !== 'disabled';
              const idleTimeoutMs =
                this.isThinkingEnabled || mayThinkSilently
                  ? THINKING_IDLE_TIMEOUT_MS
                  : (configuredIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
              const firstEventCeilingMs = INITIAL_TIMEOUT_MS * KEEPALIVE_SILENCE_CEILING_FACTOR;
              const generationCeilingMs = Math.max(
                idleTimeoutMs * KEEPALIVE_SILENCE_CEILING_FACTOR,
                Math.min(
                  MAX_KEEPALIVE_CEILING_MS,
                  Math.ceil(apiParams.max_tokens / KEEPALIVE_MIN_TOKENS_PER_SECOND) * 1000
                )
              );

              let idleTimer: ReturnType<typeof setTimeout> | undefined;
              let eventCount = 0;
              let lastEventType = '';
              let lastEventAt = Date.now();
              let lastByteAt = lastEventAt;

              const resetIdleTimer = () => {
                if (!enableIdleTimeout) return;
                if (idleTimer) clearTimeout(idleTimer);
                // Use shorter timeout for first event (initial connection)
                const limitMs = eventCount === 0 ? INITIAL_TIMEOUT_MS : idleTimeoutMs;
                const ceilingMs = eventCount === 0 ? firstEventCeilingMs : generationCeilingMs;
                const ceilingRemainingMs = ceilingMs - (Date.now() - lastEventAt);
                const timeoutMs = Math.max(0, Math.min(limitMs, ceilingRemainingMs));
                idleTimer = setTimeout(() => {
                  // Mark idle timeout for catch block (must happen before abort)
                  isIdleTimeout = true;
                  const now = Date.now();
                  // Silence since the last real event, which pings may have stretched past limitMs.
                  idleTimeoutMsForError = Math.round((now - lastEventAt) / 1000) * 1000;
                  idleTimeoutKind = eventCount === 0 ? 'first_event' : 'stream_idle';
                  const lastByteAgoMs = now - lastByteAt;
                  // Bytes inside the idle limit mean pings were holding the timer off: the ceiling
                  // fired on a model that was still generating, not on a dead connection.
                  idleTimeoutKeepalive = eventCount > 0 && lastByteAgoMs < limitMs;

                  // WARN, not error: an idle/streaming timeout is expected and
                  // recoverable (user retries); error severity would page LiveOps
                  // on a benign abort.
                  this.logger.warn('[AnthropicBackend] Stream idle timeout - no events received', {
                    model,
                    eventCount,
                    lastEventType,
                    limitMs,
                    silentMs: idleTimeoutMsForError,
                    keepalive: idleTimeoutKeepalive,
                    lastByteAgoMs,
                    toolCount: options.tools?.length || 0,
                    mcpToolCount: options.tools?.filter(t => (t as { _isMcpTool?: boolean })._isMcpTool).length || 0,
                  });
                  // Fire and forget metric emission
                  this.emitIdleTimeoutMetric(model, options.tools?.length || 0, eventCount).catch(() => {});
                  // Abort the stream - the AbortError will be caught and handled with a user-friendly message
                  (stream as { controller?: AbortController }).controller?.abort?.();
                }, timeoutMs);
              };

              // Start initial timeout. Raw body bytes also count as activity, so the keepalive pings
              // a silently thinking model sends hold the timer off, up to the silence ceiling.
              resetIdleTimer();
              onStreamBytes = () => {
                lastByteAt = Date.now();
                resetIdleTimer();
              };

              try {
                for await (const event of stream as AsyncIterable<RawMessageStreamEvent>) {
                  firstChunkAt ??= Date.now();
                  // Reset idle timer on each event
                  eventCount++;
                  lastEventType = event.type;
                  lastEventAt = Date.now();
                  lastByteAt = lastEventAt;
                  resetIdleTimer();
                  const streamedText: string[] = [];
                  if (event.type === 'content_block_start') {
                    if ('content_block' in event && event.content_block.type === 'thinking') {
                      isInThinkingBlock = true;
                      thinkingBlockIndex = event.index;
                      // Initialize the thinking block in our collection. The start event's
                      // content_block carries type/thinking (empty at start) plus signature -
                      // spread it directly; thinking_delta events accumulate into it below.
                      collectedContent[event.index] = { ...event.content_block };
                      thinkMarkerOpened = false;
                    } else if ('content_block' in event && event.content_block.type === 'tool_use') {
                      // Handle tool use start
                      const toolBlock = event.content_block;
                      // response_format=json_schema: we synthesized this
                      // tool ourselves to get structured output. Don't track it as
                      // a tool call - its input JSON IS the response content.
                      if (
                        usingResponseFormatToolUse &&
                        responseFormat?.type === 'json_schema' &&
                        toolBlock.name === responseFormat.json_schema.name
                      ) {
                        // Mark this index so input_json_delta below streams as text. Only the
                        // first block is the answer: a second would append another JSON object.
                        if (responseFormatToolIndices.size === 0) responseFormatToolIndices.add(event.index);
                      } else {
                        func[event.index] ||= {};
                        func[event.index].name = toolBlock.name;
                        func[event.index].id = toolBlock.id;
                        func[event.index].parameters = '';
                        // Also collect the tool use block
                        collectedContent[event.index] = {
                          type: 'tool_use',
                          id: toolBlock.id,
                          name: toolBlock.name,
                          input: {},
                        };
                        await cb([], { toolsUsed, toolStarted: { name: toolBlock.name, id: toolBlock.id } });
                      }
                    } else if ('content_block' in event && isProviderBlock(event.content_block)) {
                      collectedContent[event.index] = { ...event.content_block };
                      if (event.content_block.type === 'server_tool_use') {
                        // Its input streams as input_json_delta; surfaced at content_block_stop once whole.
                        serverToolInputJson.set(event.index, '');
                      } else {
                        await cb([], {
                          providerBlock: { provider: 'anthropic', block: collectedContent[event.index] },
                        });
                      }
                    } else if ('content_block' in event && event.content_block.type === 'text') {
                      // Citations are not kept: the replayed turn only needs the text.
                      collectedContent[event.index] = { type: 'text', text: event.content_block.text };
                    } else if ('content_block' in event && event.content_block.type === 'redacted_thinking') {
                      collectedContent[event.index] = { ...event.content_block };
                    }
                  } else if (event.type === 'content_block_delta') {
                    if ('delta' in event && event.delta.type === 'thinking_delta') {
                      const thinkingText = event.delta.thinking;
                      streamedOutputChars += thinkingText.length;
                      // Accumulate thinking content in the collected block - kept raw
                      // (unescaped) since this is resent to the API verbatim in tool-use loops.
                      if (collectedContent[event.index]) {
                        collectedContent[event.index].thinking += thinkingText;
                      }
                      // Escaped before it reaches the transcript: reasoning is
                      // provider-authored and can contain marker-shaped substrings that would
                      // otherwise be indistinguishable from the real <think>/</think> we wrap
                      // around it.
                      const escaped = reasoningEscaper.push(thinkingText);
                      if (escaped) {
                        if (!thinkMarkerOpened) {
                          thinkMarkerOpened = true;
                          // Tagged, not suppressed: an adaptive model opens a thinking block on
                          // every turn whether or not the caller enabled thinking (see the
                          // max_tokens note above), so this marker reaches consumers regardless.
                          await cb(markerAt(event.index, THINK_OPEN_TAG), { toolsUsed, channel: 'reasoning' });
                        }
                        streamedText[event.index] = escaped;
                        await cb(streamedText, { toolsUsed: toolsUsed, channel: 'reasoning' });
                      }
                    } else if ('delta' in event && event.delta.type === 'text_delta') {
                      const textBlock = collectedContent[event.index];
                      if (textBlock?.type === 'text') textBlock.text = `${textBlock.text}${event.delta.text}`;
                      streamedText[event.index] = event.delta.text;
                      streamedRoundText += event.delta.text;
                      streamedOutputChars += event.delta.text.length;
                      checkDegenerate(event.delta.text);
                      await cb(streamedText, {
                        toolsUsed: toolsUsed,
                        ...(usingResponseFormatNative ? { responseFormatMode: 'native' as const } : {}),
                      });
                    } else if ('delta' in event && event.delta.type === 'input_json_delta') {
                      streamedOutputChars += event.delta.partial_json?.length ?? 0;
                      // response_format=json_schema: stream the tool's
                      // input JSON deltas directly to the caller as text. This
                      // is the structured response - the caller can JSON.parse
                      // it once `[DONE]` arrives.
                      if (responseFormatToolIndices.has(event.index)) {
                        const partial = event.delta.partial_json || '';
                        if (partial) {
                          streamedText[event.index] = partial;
                          checkDegenerate(partial);
                          await cb(streamedText, {
                            toolsUsed,
                            responseFormatMode: 'tool_use',
                          });
                        }
                      } else if (serverToolInputJson.has(event.index)) {
                        const partial = event.delta.partial_json || '';
                        serverToolInputJson.set(event.index, serverToolInputJson.get(event.index) + partial);
                        checkDegenerate(partial);
                      } else {
                        // Handle tool input JSON delta
                        if (func[event.index]) {
                          func[event.index].parameters += event.delta.partial_json || '';
                        }
                        // Tool ARGUMENTS count against the same output ceiling, so a
                        // model that degenerates while writing a tool call would
                        // otherwise run to the ceiling unwatched. Feed these deltas
                        // too; the abort then also skips tool execution (see
                        // `degeneratedThisTurn`), since half-written arguments from a
                        // cut-off stream must not be executed.
                        checkDegenerate(event.delta.partial_json || '');
                        // Also accumulate in collected content
                        if (collectedContent[event.index] && collectedContent[event.index].type === 'tool_use') {
                          // We'll parse the complete JSON at the end
                        }
                      }
                    } else if ('delta' in event && event.delta.type === 'signature_delta') {
                      // Capture cryptographic signature for thinking block
                      // Signature arrives via signature_delta just before content_block_stop
                      // Required for passing thinking blocks back to the API in tool use loops
                      if (collectedContent[event.index] && collectedContent[event.index].type === 'thinking') {
                        collectedContent[event.index].signature = event.delta.signature;
                      }
                    }
                  } else if (event.type === 'content_block_stop') {
                    if (isInThinkingBlock) {
                      isInThinkingBlock = false;
                      const closing = closeThinkMarker(reasoningEscaper.flush(), thinkMarkerOpened);
                      if (closing) {
                        streamedText[event.index] = closing;
                        await cb(streamedText, { toolsUsed: toolsUsed, channel: 'reasoning' });
                      }
                    } else if (collectedContent[event.index] && collectedContent[event.index].type === 'tool_use') {
                      // Parse the complete tool input when the block ends
                      if (func[event.index] && func[event.index].parameters) {
                        try {
                          collectedContent[event.index].input = JSON.parse(func[event.index].parameters || '{}');
                        } catch (e) {
                          this.logger.warn(
                            '[AnthropicBackend] Malformed tool input JSON at content_block_stop — stream may have been truncated',
                            {
                              model,
                              toolName: func[event.index].name,
                              parametersLength: (func[event.index].parameters || '').length,
                              errorType: e instanceof Error ? e.name : typeof e,
                            }
                          );
                          collectedContent[event.index].input = {};
                        }
                      }
                    } else if (serverToolInputJson.has(event.index)) {
                      const block = collectedContent[event.index];
                      // content_block_start may omit input; the API rejects a replayed server_tool_use without one.
                      block.input ??= {};
                      const inputJson = serverToolInputJson.get(event.index);
                      if (inputJson) {
                        try {
                          block.input = JSON.parse(inputJson);
                        } catch (e) {
                          this.logger.warn(
                            '[AnthropicBackend] Malformed server tool input JSON at content_block_stop',
                            {
                              model,
                              toolName: block.name,
                              error: e instanceof Error ? e.message : String(e),
                            }
                          );
                        }
                      }
                      await cb([], { providerBlock: { provider: 'anthropic', block } });
                    }
                  } else if (this.isToolUseEvent(event)) {
                    // Handle legacy tool use events (keeping for backward compatibility)
                    func[0] ||= {};
                    const toolEvent = event as ToolUseEvent;
                    func[0].name = toolEvent.name;
                    func[0].parameters = JSON.stringify(toolEvent.input);
                    func[0].id = toolEvent.id;
                  } else if (event.type === 'message_start') {
                    // Seed the prompt's usage: message_delta is the last event, so a stream cut
                    // short (Stop, degeneration abort) never sees it, yet the provider still bills
                    // the prompt. output_tokens is left out because it is a placeholder here; the abort
                    // emits fill it from streamedOutputChars instead (see withAbortedOutputEstimate).
                    const startUsage = event.message?.usage;
                    if (startUsage) {
                      usageInfo = {
                        input_tokens: startUsage.input_tokens,
                        cache_read_input_tokens: startUsage.cache_read_input_tokens ?? undefined,
                        cache_creation_input_tokens: startUsage.cache_creation_input_tokens ?? undefined,
                        cache_creation: startUsage.cache_creation ?? undefined,
                      };
                      streamingTurnUsage = usageInfo as typeof streamingTurnUsage;
                    }
                  } else if (event.type === 'message_delta') {
                    // Capture usage information for cache stats and outer-scope
                    // multi-turn accounting (see streamingTurnUsage).
                    if ('usage' in event) {
                      // Cumulative counts, so they replace message_start's; a null field keeps
                      // the seeded value rather than erasing it.
                      const deltaUsage = Object.fromEntries(Object.entries(event.usage).filter(([, v]) => v != null));
                      usageInfo = { ...usageInfo, ...deltaUsage };
                      streamingTurnUsage = usageInfo as typeof streamingTurnUsage;
                    }
                    // The terminal message_delta carries delta.stop_reason. Keep the
                    // last non-null value so a truncated turn ('max_tokens') is reported.
                    const deltaStopReason = event.delta?.stop_reason;
                    if (deltaStopReason) {
                      stopReason = deltaStopReason;
                      roundStopReason = deltaStopReason;
                    }
                  } else if (event.type === 'message_stop') {
                    sawMessageStop = true;
                  }
                }
              } finally {
                // CRITICAL: Always cleanup idle timer to prevent memory leaks. Unbind the byte hook
                // first: a chunk the body pipe already read could otherwise re-arm it.
                onStreamBytes = () => {};
                if (idleTimer) clearTimeout(idleTimer);
                modelDoneAt = Date.now();
              }

              // Same shape as the idle-timeout check below: the guard aborted, but the
              // stream ended naturally instead of throwing AbortError, so the catch
              // block never ran. Emit the degeneration stop reason and stop here
              // rather than falling through to the clean terminal path, which would
              // report this turn as a normal finish.
              if (degenerateVerdict) {
                this.logger.warn('[AnthropicBackend] Stream ended after degeneration abort - reporting partial reply', {
                  model,
                  charsBeforeAbort: degenerateVerdict.totalChars,
                });
                const degenerateUsage = withAbortedOutputEstimate(usageInfo as AnthropicUsage);
                await cb([], {
                  toolsUsed,
                  stopReason: DEGENERATE_STREAM_STOP_REASON,
                  // Forward the accumulated usage the clean terminal path forwards.
                  // Omitting it drops settlement to the local tokenizer estimate, and a
                  // degenerate turn is the worst case for an estimate: real output is large.
                  inputTokens: accumInputTokens + (degenerateUsage?.input_tokens ?? 0),
                  outputTokens: accumOutputTokens + (degenerateUsage?.output_tokens ?? 0),
                  ...reasoningSoFar(degenerateUsage),
                  cacheReadInputTokens: totalCacheTokens(
                    accumCacheReadTokens,
                    degenerateUsage?.cache_read_input_tokens
                  ),
                  cacheCreationInputTokens: totalCacheTokens(
                    accumCacheWriteTokens,
                    degenerateUsage?.cache_creation_input_tokens
                  ),
                  turnUsage: appendAnthropicTurn(accumTurnUsage, degenerateUsage),
                });
                resolve();
                return;
              }

              // If idle timeout was triggered but the stream ended naturally (e.g., HTTP connection dropped
              // without abort working), reject rather than continuing with partial/corrupt tool parameters
              if (isIdleTimeout) {
                // WARN, not error: same benign idle timeout the abort branch below logs at warn.
                this.logger.warn(
                  '[AnthropicBackend] Stream ended after idle timeout - rejecting to avoid processing partial data',
                  {
                    model,
                    toolCount: options.tools?.length || 0,
                    idleTimeoutMs: idleTimeoutMsForError,
                    funcEntries: func.filter(f => f?.name).length,
                  }
                );
                reject(streamTimeoutError());
                return;
              }

              if (!sawMessageStop) {
                streamEndedEarlyThisTurn = true;
                if (isInThinkingBlock) {
                  isInThinkingBlock = false;
                  const closingText = closeThinkMarker(reasoningEscaper.flush(), thinkMarkerOpened);
                  if (closingText)
                    await cb(markerAt(thinkingBlockIndex, closingText), { toolsUsed, channel: 'reasoning' });
                }
                if (options.abortSignal?.aborted) {
                  this.logger.info('[AnthropicBackend] Stream ended before message_stop after abort', { model });
                  const abortedUsage = withAbortedOutputEstimate(usageInfo as AnthropicUsage);
                  await cb([], {
                    toolsUsed,
                    stopReason: STREAM_ABORTED_STOP_REASON,
                    inputTokens: accumInputTokens + (abortedUsage?.input_tokens ?? 0),
                    outputTokens: accumOutputTokens + (abortedUsage?.output_tokens ?? 0),
                    ...reasoningSoFar(abortedUsage),
                    cacheReadInputTokens: totalCacheTokens(accumCacheReadTokens, abortedUsage?.cache_read_input_tokens),
                    cacheCreationInputTokens: totalCacheTokens(
                      accumCacheWriteTokens,
                      abortedUsage?.cache_creation_input_tokens
                    ),
                    turnUsage: appendAnthropicTurn(accumTurnUsage, abortedUsage),
                  });
                  resolve();
                  return;
                }
                this.logger.warn('[AnthropicBackend] Stream ended before message_stop - rejecting as truncated', {
                  model,
                  eventCount,
                  lastEventType,
                  funcEntries: func.filter(f => f?.name).length,
                });
                // Worded to include "stream timeout" so the completion loop's
                // isStreamIdleTimeoutError (services/src/llm/llmErrorPredicates.ts) retries once and
                // then falls back, the same as
                // the Bedrock truncation error in bedrockBackend/base.ts. The "without message_stop"
                // phrase must stay in sync with isTruncatedStreamError in llmErrorPredicates.ts. Must not say
                // "aborted": isAbortError would then treat it as a benign cancel.
                reject(
                  new Error(
                    `Anthropic API stream timeout - the stream ended after ${eventCount} events without message_stop, so the response is truncated.`
                  )
                );
                return;
              }

              // Safety-classifier refusal. The API returns HTTP 200 with stop_reason: 'refusal' and
              // empty/partial content when its cyber/bio classifiers decline a request - which can
              // false-positive on benign adjacent work. Rather than surfacing a hard refusal, throw a
              // recognized error so the completion loop's existing fallback machinery
              // (shouldTriggerFallback -> getLlmWithFallback) continues on the model's fallback chain.
              // Scoped to models whose refusalFallback resolves true so a *genuine*
              // refusal from any other model still surfaces unchanged; any partial output here is
              // discarded by the retry (the loop resets streaming state before re-running).
              if (throwsOnRefusal(stopReason)) {
                this.logger.warn(
                  '[AnthropicBackend] Safety classifier refusal — falling back to an alternative model',
                  {
                    model,
                  }
                );
                reject(safetyRefusal(streamingTurnUsage));
                return;
              }

              // Store the collected content regardless of thinking: server tool blocks must be
              // replayed too (see pushToolMessages). The accumulator holds content-block-shaped
              // objects built from the stream; bridge to the typed ContentBlock[] at this boundary.
              // Empty text blocks are dropped because the API rejects them on replay.
              if (collectedContent.length > 0) {
                this.lastAssistantContent = collectedContent.filter(
                  c => c != null && !(c.type === 'text' && !c.text)
                ) as unknown as ContentBlock[];
              }
              const firstToolUseIndex = collectedContent.findIndex(c => c?.type === 'tool_use');
              this.pendingPreToolText =
                options.executeTools === false
                  ? undefined
                  : (firstToolUseIndex === -1 ? collectedContent : collectedContent.slice(0, firstToolUseIndex))
                      .flatMap(c => (c?.type === 'text' && typeof c.text === 'string' ? [c.text] : []))
                      .join('');

              // Extract cache stats if caching was enabled and usage info is available
              let cacheStats;
              if (cacheStrategy?.enableCaching && usageInfo) {
                const adapter = getCachingAdapter(ModelBackend.Anthropic);
                cacheStats = adapter.extractCacheStats({ usage: usageInfo }, model);

                if (cacheStats) {
                  logCacheStats(this.logger, cacheStats);
                }
              }

              // Check if we have tools to execute before signaling completion
              const hasToolsToExecute = func.some(f => f && f.name);
              if (!hasToolsToExecute) {
                logToolRound(this.logger, {
                  model,
                  round: toolCallCount,
                  msToFirstChunk: firstChunkAt === null ? null : firstChunkAt - roundStart,
                  modelMs: modelDoneAt - roundStart,
                  roundMs: Date.now() - roundStart,
                  sinceRequestMs: Date.now() - requestStartedAt,
                  stopReason: stopReason ?? null,
                  tools: [],
                });
                // Log when model returns without using tools despite tools being available
                // This helps diagnose "blank chat" issues with MCP tools
                if (options.tools && options.tools.length > 0) {
                  const mcpToolCount = options.tools.filter(t => (t as { _isMcpTool?: boolean })._isMcpTool).length;
                  const hasContent = collectedContent.some(c => {
                    const block = c as { type?: string; text?: string };
                    return block.type === 'text' && !!block.text?.trim();
                  });
                  if (!hasContent && mcpToolCount > 0) {
                    this.logger.warn(
                      `⚠️ [AnthropicBackend] Model returned empty content with ${mcpToolCount} MCP tools available. ` +
                        `Total tools: ${options.tools.length}. This may indicate tool overload or model confusion.`
                    );
                  }
                }
                // Forward token usage captured from the message_delta event so
                // downstream consumers (cliCompletions credit tracking, SSE
                // `credits.used`) see real costs instead of a 0/1-credit floor.
                // OpenAI's backend does this on every per-chunk emit; Anthropic
                // was silently dropping it on the non-tool path.
                // Add this turn's tokens to any accumulated total from prior
                // recursive turns (multi-turn tool sessions) so the terminal
                // cb carries the full Anthropic-billable usage.
                const usage = usageInfo as { input_tokens?: number; output_tokens?: number } | undefined;
                // Early-warning canary: this is the original under-billing bug.
                // If Anthropic ever changes the message_delta event shape and
                // stops emitting usage, we'd silently revert to 0-token billing.
                // accumInputTokens > 0 means this is a continuation turn that
                // already has prior usage, so missing usage here is expected
                // for short final turns; only warn on standalone terminal turns.
                // output_tokens, not `usage` itself: message_start seeds input before any delta.
                if (usage?.output_tokens == null && accumInputTokens === 0 && accumOutputTokens === 0) {
                  this.logger.warn(
                    '[AnthropicBackend] Terminal streaming turn ended without usage info from message_delta. ' +
                      'Billing will report 0 tokens for this call. This may indicate an Anthropic API regression.',
                    { model }
                  );
                }
                // Forward Anthropic cache token deltas. These are
                // billed at 0.1x input rate (read) / 1.25x input rate (write)
                // and are tracked separately so credit accounting can apply
                // the correct multipliers.
                const usageWithCache = usage as
                  | {
                      input_tokens?: number;
                      output_tokens?: number;
                      cache_read_input_tokens?: number;
                      cache_creation_input_tokens?: number;
                    }
                  | undefined;
                await cb([], {
                  toolsUsed,
                  cacheStats,
                  inputTokens: accumInputTokens + (usage?.input_tokens || 0),
                  outputTokens: accumOutputTokens + (usage?.output_tokens || 0),
                  ...reasoningSoFar(usage),
                  // Accumulated across tool turns: the provider bills cache per API call.
                  cacheReadInputTokens: totalCacheTokens(accumCacheReadTokens, usageWithCache?.cache_read_input_tokens),
                  cacheCreationInputTokens: totalCacheTokens(
                    accumCacheWriteTokens,
                    usageWithCache?.cache_creation_input_tokens
                  ),
                  turnUsage: appendAnthropicTurn(accumTurnUsage, usageWithCache),
                  ...(usingResponseFormatToolUse ? { responseFormatMode: 'tool_use' as const } : {}),
                  ...(usingResponseFormatNative ? { responseFormatMode: 'native' as const } : {}),
                  ...(usingResponseFormatPrompt ? { responseFormatMode: 'best-effort' as const } : {}),
                  ...(stopReason ? { stopReason } : {}),
                });
              }
              resolve();
            } catch (error) {
              // Always clear request timeout on error (if it was set)
              if (requestTimeout) clearTimeout(requestTimeout);

              // Check if this is an abort error
              const isAbortError =
                error instanceof Error &&
                (error.message.includes('aborted') ||
                  error.message.includes('AbortError') ||
                  error.name === 'AbortError');

              // Check if this was our request timeout (vs user-initiated abort)
              const isRequestTimeout = requestAbortController.signal.aborted;

              if (isAbortError) {
                if (isRequestTimeout) {
                  // Request timeout - reject with specific error so caller can handle.
                  // WARN, not error: benign/recoverable abort - keeps it out of the
                  // CloudWatch ERROR->LiveOps/Slack alert path.
                  this.logger.warn('[AnthropicBackend] Request aborted due to timeout', {
                    model,
                    toolCount: options.tools?.length || 0,
                  });
                  reject(createAnthropicRequestTimeoutError(requestTimeoutMs));
                } else if (degenerateVerdict) {
                  // Our own abort after the output degenerated into repetition.
                  // Resolve rather than reject: the text emitted before the loop
                  // started has already reached the caller through `cb` and is
                  // normally the useful answer, so throwing an error here would
                  // discard a good partial reply. Emit a terminal cb first (the
                  // same shape as the clean path) so the caller learns WHY the
                  // stream ended; DEGENERATE_STREAM_STOP_REASON is deliberately
                  // outside CLEAN_FINISH_REASONS, so the reply renders with a
                  // truncation notice rather than as a normal completion.
                  this.logger.warn('[AnthropicBackend] Returning partial reply after degeneration abort', {
                    model,
                    charsBeforeAbort: degenerateVerdict.totalChars,
                    repeats: degenerateVerdict.repeats,
                  });
                  // `usageInfo` is out of scope in this catch; streamingTurnUsage holds the
                  // same counts (message_start's prompt usage, since message_delta never came).
                  const degenerateUsage = withAbortedOutputEstimate(streamingTurnUsage);
                  await cb([], {
                    toolsUsed,
                    stopReason: DEGENERATE_STREAM_STOP_REASON,
                    inputTokens: accumInputTokens + (degenerateUsage?.input_tokens || 0),
                    outputTokens: accumOutputTokens + (degenerateUsage?.output_tokens || 0),
                    ...reasoningSoFar(degenerateUsage),
                    cacheReadInputTokens: totalCacheTokens(
                      accumCacheReadTokens,
                      degenerateUsage?.cache_read_input_tokens
                    ),
                    cacheCreationInputTokens: totalCacheTokens(
                      accumCacheWriteTokens,
                      degenerateUsage?.cache_creation_input_tokens
                    ),
                    turnUsage: appendAnthropicTurn(accumTurnUsage, degenerateUsage),
                  });
                  resolve();
                } else if (isIdleTimeout) {
                  // Idle timeout - the stream was aborted due to no events being received
                  // The abort causes AbortError to be thrown, which we catch here.
                  // WARN, not error: benign/recoverable abort - keeps it out of the
                  // CloudWatch ERROR->LiveOps/Slack alert path.
                  this.logger.warn('[AnthropicBackend] Stream aborted due to idle timeout', {
                    model,
                    toolCount: options.tools?.length || 0,
                    idleTimeoutMs: idleTimeoutMsForError,
                  });
                  reject(streamTimeoutError());
                } else {
                  // User-initiated abort - resolve gracefully
                  this.logger.debug('Anthropic request was aborted (likely client disconnect)');
                  resolve();
                }
              } else {
                reject(error);
              }
            } finally {
              release?.();
            }
          })();
        });

        // If there are tool calls, execute them and continue the conversation.
        // Skipped entirely when the guard aborted this turn: the point of the abort
        // is that the run STOPS, and any tool call collected before the loop began
        // is from a stream we deliberately cut off, so executing it and recursing
        // would resume the run, overwrite the degeneration stop reason, and replay
        // stale assistant content.
        if (!degeneratedThisTurn && !streamEndedEarlyThisTurn && func.some(f => f && f.name)) {
          // Track tool usage first (including ID for history reconstruction)
          const toolCallNames = func.filter(t => t?.name).map(t => t.name);
          this.logger.info('[Tool Execution] Model requested tool calls', {
            model,
            toolCallCount,
            toolsRequested: toolCallNames,
            toolCount: toolCallNames.length,
            messageCountBefore: messages.length,
          });

          for (const tool of func) {
            // Allow empty parameters (some tools don't require input)
            if (!tool || !tool.name) continue;
            toolsUsed.push({
              name: tool.name,
              arguments: tool.parameters || '{}',
              id: tool.id,
            });
          }

          // Check if we should execute tools or just report them
          if (options.executeTools !== false) {
            // Resolve which tools are executable (filter out missing toolFns early)
            type ResolvedTool = {
              id: string;
              name: string;
              parameters: string;
              parsedParams: Record<string, unknown>;
              toolFn: (params: Record<string, unknown>) => Promise<{ toString(): string }>;
              isMcpTool: boolean;
            };
            const resolvedTools: ResolvedTool[] = [];
            for (const tool of func) {
              if (!tool || !tool.name) continue;
              const { id, name } = tool;
              const parameters = tool.parameters || '{}';
              const toolDef = options.tools?.find(t => t.toolSchema.name === name);
              const toolFn = toolDef?.toolFn;
              const isMcpTool = toolDef?._isMcpTool ?? false;

              if (!toolFn) {
                this.logger.warn('[Tool Execution] Tool function not found', {
                  model,
                  toolName: name,
                  availableTools: options.tools?.map(t => t.toolSchema.name) || [],
                });
                continue;
              }

              const parsedParams = this.tryParseToolParams(
                parameters,
                { id, name, model, isMcpTool, streaming: true },
                messages
              );
              if (!parsedParams) {
                // Normalize the toolsUsed entry so callers can safely JSON.parse arguments
                const entry = toolsUsed.find(t => t.name === name && t.id === id);
                if (entry) entry.arguments = '{}';
                // Mirrors the non-streaming site below: stamp toolsUsed too, so a call that
                // never ran (not merely failed) still shows as such in promptMeta.
                recordToolResult(
                  toolsUsed,
                  { id, name },
                  'Error: Tool parameters were corrupted due to a stream interruption. Please retry.',
                  false
                );
                continue;
              }

              resolvedTools.push({ id: id ?? '', name, parameters, parsedParams, toolFn, isMcpTool });
            }

            // Execute tools - parallel by default, sequential when opted out
            const parallelEnabled = options.parallelToolExecution !== false;

            type ToolPayload = {
              id: string;
              name: string;
              parameters: string;
              isMcpTool: boolean;
              result: { toString(): string };
              durationMs: number;
            };

            this.logger.info('[Tool Execution] Executing tools', {
              model,
              mode: parallelEnabled && resolvedTools.length > 1 ? 'parallel' : 'sequential',
              toolCallIteration: toolCallCount + 1,
              toolNames: resolvedTools.map(t => t.name),
            });

            const batchOutcomes = await executeToolsBatch<ToolPayload>(
              resolvedTools.map(({ id, name, parameters, parsedParams, toolFn, isMcpTool }) => async () => {
                this.logger.info('[Tool Execution] Executing tool', {
                  model,
                  toolName: name,
                  isMcpTool,
                  toolCallIteration: toolCallCount + 1,
                  parameterKeys: Object.keys(parsedParams),
                });
                const toolStartTime = Date.now();
                try {
                  const result = await toolFn(parsedParams);
                  return { id, name, parameters, isMcpTool, result, durationMs: Date.now() - toolStartTime };
                } catch (error) {
                  throw tagToolDuration(error, Date.now() - toolStartTime);
                }
              }),
              { parallel: parallelEnabled, maxConcurrency: options.maxParallelTools }
            );

            // Map batch outcomes back to tool metadata for injection
            type ToolOutcome =
              | {
                  ok: true;
                  id: string;
                  name: string;
                  parameters: string;
                  isMcpTool: boolean;
                  result: { toString(): string };
                  durationMs: number;
                }
              | { ok: false; id: string; name: string; parameters: string; error: unknown; durationMs?: number };

            const outcomes: ToolOutcome[] = batchOutcomes.map((outcome, i) =>
              outcome.ok
                ? { ok: true as const, ...outcome.result }
                : {
                    ok: false as const,
                    id: resolvedTools[i].id,
                    name: resolvedTools[i].name,
                    parameters: resolvedTools[i].parameters,
                    error: outcome.error,
                    durationMs: readToolDuration(outcome.error),
                  }
            );

            // The single shared guard for this whole recursive chain - reused unchanged if an
            // earlier level already created one, so a CHAINED tool's artifact and any text
            // buffered ahead of it (at any depth) stay in one true generation order. See
            // createRecursiveArtifactGuard.
            const inheritedArtifactGuard = options._internal?.artifactGuard;
            let artifactGuard = inheritedArtifactGuard;

            // Track artifact streaming: Anthropic tends to echo raw <artifact> markup back in
            // its final reply after seeing it in the tool result, and the reply parser would
            // render that echo as a second, empty card - strip it from history (below) and,
            // as a backstop, from the recursive completion's buffered text (after the loop).
            // Inject results in original order (required by Anthropic API)
            for (const outcome of outcomes) {
              // Anthropic API requires a tool_use_id; generate a fallback if the model omitted one.
              // Other backends (OpenAI, xAI, etc.) always receive IDs from their APIs.
              const toolId = outcome.id || crypto.randomUUID();
              if (outcome.ok) {
                const resultStr = outcome.result.toString();

                this.logger.info('[Tool Execution] Tool completed successfully', {
                  model,
                  toolName: outcome.name,
                  isMcpTool: outcome.isMcpTool,
                  durationMs: outcome.durationMs,
                  resultLength: resultStr.length,
                });

                // Track per-outcome whether this specific tool produced artifacts, so the
                // history-side strip below picks the right placeholder for THIS result.
                let thisToolHadArtifact = false;

                // For tools that return artifacts (like recharts), stream the result directly
                await handleToolResultStreaming(
                  outcome.name,
                  outcome.result,
                  async (results, artifactInfo) => {
                    thisToolHadArtifact = true;
                    if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(cb);
                    await artifactGuard.emitArtifact(results, {
                      inputTokens: 0,
                      outputTokens: 0,
                      toolsUsed,
                      ...artifactInfo,
                    });
                  },
                  declaredArtifactType(options.tools, outcome.name)
                );

                // Strip artifact markup from every tool result, not only the ones that streamed,
                // so the model never sees the markup it could echo into its final reply.
                const sanitizedResult = stripToolArtifactMarkup(
                  resultStr,
                  thisToolHadArtifact ? ARTIFACT_DELIVERED_PLACEHOLDER : ARTIFACT_REMOVED_PLACEHOLDER
                );

                // outcome.id (not toolId, which falls back to a fresh randomUUID) is what
                // toolsUsed was pushed with, so it's what correlates back to that entry.
                // Record the sanitized string, not resultStr - that's what the model actually saw.
                recordToolResult(
                  toolsUsed,
                  { id: outcome.id, name: outcome.name },
                  sanitizedResult,
                  true,
                  outcome.durationMs
                );

                this.pushToolMessages(
                  messages,
                  { id: toolId, name: outcome.name, parameters: outcome.parameters },
                  sanitizedResult
                );
              } else {
                // Re-throw permission denials; inject error result for all others
                if (outcome.error instanceof PermissionDeniedError) throw outcome.error;

                const errorMessage = outcome.error instanceof Error ? outcome.error.message : 'Unknown error';
                this.logger[toolFailureLogLevel(outcome.error)]('[Tool Execution] Tool failed', {
                  model,
                  toolName: outcome.name,
                  error: errorMessage,
                });

                // Strip too - matches the success path above (openaiBackend does the same for
                // its error branch) so an error message can't carry echoable artifact markup.
                const observation = stripToolArtifactMarkup(
                  `Error processing ${outcome.name} tool: ${errorMessage}`,
                  ARTIFACT_REMOVED_PLACEHOLDER
                );
                recordToolResult(
                  toolsUsed,
                  { id: outcome.id, name: outcome.name },
                  observation,
                  false,
                  outcome.durationMs
                );
                this.pushToolMessages(
                  messages,
                  { id: toolId, name: outcome.name, parameters: outcome.parameters },
                  observation
                );
              }
            }

            logToolRound(this.logger, {
              model,
              round: toolCallCount,
              msToFirstChunk: firstChunkAt === null ? null : firstChunkAt - roundStart,
              modelMs: modelDoneAt - roundStart,
              roundMs: Date.now() - roundStart,
              sinceRequestMs: Date.now() - requestStartedAt,
              stopReason: roundStopReason,
              tools: summarizeToolOutcomes(outcomes),
            });

            if (shouldEndTurnAfterTools(toolCallNames, options.tools, streamedRoundText)) {
              this.logger.info('[Tool Execution] Ending turn: answer already streamed, only end-of-turn tools ran', {
                model,
                toolsExecuted: toolCallNames,
              });
              // Same terminal shape as the no-tool end of turn, carrying the whole chain's usage.
              await (artifactGuard?.callback ?? cb)([], {
                toolsUsed,
                inputTokens: accumInputTokens + (streamingTurnUsage?.input_tokens || 0),
                outputTokens: accumOutputTokens + (streamingTurnUsage?.output_tokens || 0),
                ...reasoningSoFar(streamingTurnUsage),
                cacheReadInputTokens: totalCacheTokens(
                  accumCacheReadTokens,
                  streamingTurnUsage?.cache_read_input_tokens
                ),
                cacheCreationInputTokens: totalCacheTokens(
                  accumCacheWriteTokens,
                  streamingTurnUsage?.cache_creation_input_tokens
                ),
                turnUsage: appendAnthropicTurn(accumTurnUsage, streamingTurnUsage),
                stopReason: 'tool_use',
              });
              if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
              return;
            }

            // Add newline separator before recursive call to ensure proper markdown rendering
            await cb(['\n\n'], { toolsUsed });

            // Log before recursive call with full context
            this.logger.info('[Tool Execution] Making recursive call after tool execution', {
              model,
              toolCallIteration: toolCallCount + 1,
              messageCountAfter: messages.length,
              toolsExecuted: func.filter(t => t?.name).map(t => t.name),
              totalToolsUsed: toolsUsed.length,
            });

            // Keep tools available for all tool types to enable chaining
            // (e.g., web_search -> web_search, web_search -> web_fetch)
            // The MAX_TOOL_CALLS limit prevents infinite loops
            // Carry this turn's tokens forward so the terminal recursive call
            // emits the full multi-turn billable total to cb.
            await this.complete(
              model,
              messages,
              {
                ...options,
                // First-turn-only tool_choice: after tools run, let the model synthesize.
                tool_choice: 'auto',
                _internal: {
                  ...options._internal,
                  toolCallCount: toolCallCount + 1,
                  accumInputTokens: accumInputTokens + (streamingTurnUsage?.input_tokens || 0),
                  accumOutputTokens: accumOutputTokens + (streamingTurnUsage?.output_tokens || 0),
                  // Cache tokens are billed per API call - accumulate like input/output.
                  accumCacheReadTokens: accumCacheReadTokens + (streamingTurnUsage?.cache_read_input_tokens || 0),
                  accumCacheWriteTokens: accumCacheWriteTokens + (streamingTurnUsage?.cache_creation_input_tokens || 0),
                  accumTurnUsage: appendAnthropicTurn(accumTurnUsage, streamingTurnUsage),
                  accumReasoningTokens: addReasoningTokens(
                    accumReasoningTokens,
                    reasoningTokensFromUsage(streamingTurnUsage)
                  ),
                  artifactGuard,
                },
              },
              artifactGuard?.callback ?? cb,
              toolsUsed
            );

            // Only the level that created the guard (none inherited on entry) flushes it -
            // an inherited guard belongs to an ancestor, which flushes it after this whole
            // subtree (including this call) has fully resolved.
            if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
          } else {
            // New behavior: just pass tool calls through callback, don't execute
            // Include thinking blocks for Anthropic extended thinking
            const thinkingBlocks = this.getThinkingBlocks();
            this.logger.debug(
              `[Tool Execution] executeTools=false, passing tool calls to callback with ${thinkingBlocks?.length || 0} thinking blocks`
            );
            // Terminal leaf - emit accumulated total plus this turn's tokens.
            await cb([null], {
              toolsUsed,
              thinking: thinkingBlocks,
              inputTokens: accumInputTokens + (streamingTurnUsage?.input_tokens || 0),
              outputTokens: accumOutputTokens + (streamingTurnUsage?.output_tokens || 0),
              ...reasoningSoFar(streamingTurnUsage),
              cacheReadInputTokens: totalCacheTokens(accumCacheReadTokens, streamingTurnUsage?.cache_read_input_tokens),
              cacheCreationInputTokens: totalCacheTokens(
                accumCacheWriteTokens,
                streamingTurnUsage?.cache_creation_input_tokens
              ),
              turnUsage: appendAnthropicTurn(accumTurnUsage, streamingTurnUsage),
            });
          }
          return; // Exit after handling tools
        }
      } else {
        // Non-streaming path
        // Acquire a semaphore slot for the API call (scheduled fairly per tenant,
        // abortable while waiting). Non-streaming receives the full body on resolve,
        // so the slot releases immediately after. Acquire lives inside the try so an
        // abort while waiting propagates to generateResponse's outer abort handling.
        let response;
        let roundStart = Date.now();
        let release: SlotRelease | undefined;
        try {
          const slotRequestedAt = Date.now();
          release = await acquireSlot({ tenantKey: this._tenantKey, signal: options.abortSignal });
          options._internal?.turnTelemetry?.onSemaphoreWait(Date.now() - slotRequestedAt);
          // After the slot, so a long queue wait cannot age the token past the SDK's refresh.
          const client = await this.clientForNextRequest(options.abortSignal);
          roundStart = Date.now();
          // Wrap with retry for transient network errors (TLS abort, fetch terminated)
          const evaluation = options._internal?.evaluation;
          if (evaluation) {
            const info = this._dispatch.for(model);
            if (!info) throw new BadRequestError('Evaluation model metadata missing.');
            assertAnthropicEvaluationWire(apiParams, info.contextWindow);
            await evaluation.admit(info, apiParams.model, apiParams.max_tokens);
          }
          const singleAttempt = retrySignal ? client.withOptions({ fetch: this.fetchOnce }) : undefined;
          response =
            retrySignal && singleAttempt
              ? await retryAbortAware(
                  () =>
                    singleAttempt.messages.create(apiParams, {
                      signal: retrySignal,
                      maxRetries: 0,
                      ...(requestExtraHeaders ? { headers: requestExtraHeaders } : {}),
                    }),
                  retrySignal,
                  {
                    ...(options.retryMode === 'single-attempt' ? { maxAttempts: 1 } : {}),
                    onRetry: ({ error, delayMs }) => {
                      this.logger.warn('Retrying Anthropic completion', { model, delayMs });
                      options._internal?.turnTelemetry?.onRetry({ error, delayMs, model });
                    },
                  }
                )
              : await withRetry(
                  () =>
                    client.messages.create(apiParams, {
                      signal: options.abortSignal,
                      ...(evaluation ? { maxRetries: 0 } : {}),
                      ...(requestExtraHeaders ? { headers: requestExtraHeaders } : {}),
                    }),
                  {
                    maxRetries: evaluation ? 0 : 3,
                    initialDelayMs: 500,
                    maxDelayMs: 10000,
                    jitterFactor: 0.25,
                    isRetryable: err => isRetryableError(err) && !isUserInitiatedAbort(err, options.abortSignal),
                    logger: this.logger,
                    abortSignal: options.abortSignal,
                    onRetry: ({ error, delayMs }) =>
                      options._internal?.turnTelemetry?.onRetry({ error, delayMs, model }),
                  }
                ).then(r => r.result);
          requestAccepted = true;
          if (evaluation) {
            const answered = response;
            await reconcileAfterDispatch(
              evaluation,
              () => anthropicEvaluationUsage(answered, apiParams.model),
              this.logger
            );
          }
        } finally {
          release?.();
        }
        if (options.retryMode === 'single-attempt') {
          if (!('model' in response) || response.model !== apiParams.model)
            throw new Error('Provider response model identity is unverified');
          const measured = 'usage' in response ? response.usage : undefined;
          assertMeasuredProviderUsage({
            inputTokens: measured?.input_tokens,
            outputTokens: measured?.output_tokens,
            ...(measured?.cache_read_input_tokens !== undefined
              ? { cacheReadInputTokens: measured.cache_read_input_tokens }
              : {}),
            ...(measured?.cache_creation_input_tokens !== undefined
              ? { cacheCreationInputTokens: measured.cache_creation_input_tokens }
              : {}),
            ...(measured?.cache_creation?.ephemeral_1h_input_tokens !== undefined
              ? { cacheWrite1hInputTokens: measured.cache_creation.ephemeral_1h_input_tokens }
              : {}),
          });
          if (!retrySignal?.aborted && measured) {
            const turnUsage = appendAnthropicTurn(undefined, {
              ...measured,
              cache_read_input_tokens: measured.cache_read_input_tokens ?? undefined,
              cache_creation_input_tokens: measured.cache_creation_input_tokens ?? undefined,
            });
            await cb([], { ...turnUsage[0], turnUsage });
          }
        }
        if (retrySignal?.aborted) {
          const usage = 'usage' in response ? response.usage : undefined;
          const stopReason = 'stop_reason' in response ? response.stop_reason : undefined;
          await reportUsageOnAbort(
            retrySignal,
            cb,
            usage
              ? {
                  inputTokens: usage.input_tokens,
                  outputTokens: usage.output_tokens,
                  cacheReadInputTokens: usage.cache_read_input_tokens ?? undefined,
                  cacheCreationInputTokens: usage.cache_creation_input_tokens ?? undefined,
                  turnUsage: appendAnthropicTurn(undefined, {
                    ...usage,
                    cache_read_input_tokens: usage.cache_read_input_tokens ?? undefined,
                    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? undefined,
                  }),
                  ...reasoningSoFar(usage),
                  ...(stopReason ? { stopReason } : {}),
                }
              : undefined
          );
        }
        const modelDoneAt = Date.now();
        const streamedText: string[] = [];

        if ('content' in response && Array.isArray(response.content)) {
          this.lastAssistantContent = response.content as ContentBlock[];
          const firstToolUseIndex = this.lastAssistantContent.findIndex(content => content.type === 'tool_use');
          this.pendingPreToolText =
            options.executeTools === false
              ? undefined
              : this.lastAssistantContent
                  .slice(0, firstToolUseIndex === -1 ? undefined : firstToolUseIndex)
                  .flatMap(content => (content.type === 'text' ? [content.text] : []))
                  .join('');
          let responseFormatToolEmitted = false;

          for (let i = 0; i < response.content.length; i++) {
            const content = response.content[i] as ContentBlock;
            if (!retrySignal && isProviderBlock(content)) {
              // Flush the text so far first, so the caller sees blocks and text in response order.
              if (streamedText.length > 0) await cb(streamedText.splice(0), { toolsUsed });
              await cb([], { providerBlock: { provider: 'anthropic', block: { ...content } } });
            } else if ('text' in content) {
              streamedText.push(content.text);
              // Log each text block for debugging
              this.logger.debug('[AnthropicBackend] Text block extracted', {
                blockIndex: i,
                textLength: content.text.length,
              });
            } else if ('type' in content) {
              if (!retrySignal && content.type === 'tool_use') {
                // response_format=json_schema: the synthesized tool's
                // input IS the structured response - emit it as text instead of
                // tracking it as a tool call.
                if (
                  usingResponseFormatToolUse &&
                  responseFormat?.type === 'json_schema' &&
                  content.name === responseFormat.json_schema.name
                ) {
                  // Only the first block is the answer, as on the streaming path.
                  if (!responseFormatToolEmitted) streamedText.push(JSON.stringify(content.input ?? {}));
                  responseFormatToolEmitted = true;
                } else {
                  // Handle tool use in non-streaming response
                  func[i] ||= {};
                  func[i].name = content.name;
                  func[i].id = content.id;
                  func[i].parameters = JSON.stringify(content.input || {});
                }
              } else if (content.type === 'thinking') {
                // Log if thinking blocks are present (shouldn't be if thinking is disabled)
                this.logger.warn('[AnthropicBackend] Unexpected thinking block in response', {
                  blockIndex: i,
                  thinkingLength: content.thinking?.length || 0,
                });
              }
            }
          }
        }

        // Safety-classifier refusal on the non-streaming path (mirrors the streaming branch
        // above). A stream=false request for a refusalFallback model - reachable when a
        // caller sets stream:false even for a Fable model - returns HTTP 200 with stop_reason:'refusal'
        // and empty content; without this the caller would see a silently-empty completion and no
        // fallback. Throw the same recognized error so the completion loop continues on the fallback chain.
        const nonStreamStopReason =
          'stop_reason' in response ? (response as { stop_reason?: string }).stop_reason : undefined;
        if (throwsOnRefusal(nonStreamStopReason)) {
          this.logger.warn('[AnthropicBackend] Safety classifier refusal (non-streaming) — falling back', { model });
          throw safetyRefusal(('usage' in response ? response.usage : undefined) as AnthropicUsage);
        }

        // Populate toolsUsed from func (non-streaming path)
        // Include ID for history reconstruction
        const recordToolCalls = () => {
          for (const tool of func) {
            // Allow empty parameters (some tools don't require input)
            if (tool?.name) {
              toolsUsed.push({
                name: tool.name,
                arguments: tool.parameters || '{}',
                id: tool.id,
              });
            }
          }
        };
        // A reported (not executed) call is recorded only for the [null] send below: every send
        // carrying toolsUsed becomes its own tool_use frame for the completions API.
        if (options.executeTools !== false) recordToolCalls();

        const usage = 'usage' in response ? response.usage : undefined;
        const usageWithCacheNS = usage as
          | {
              input_tokens?: number;
              output_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            }
          | undefined;
        // Only emit tokens on the terminal turn (no further tool execution will
        // happen). Intermediate turns omit usage so cliCompletions' assign-not-add
        // wrappedOnChunk doesn't clobber the accumulated total. The terminal turn
        // emits accumulated total plus this turn - same shape as the streaming path.
        const isTerminalTurn = !func.some(f => f && f.name);
        if (isTerminalTurn) {
          logToolRound(this.logger, {
            model,
            round: toolCallCount,
            msToFirstChunk: null,
            modelMs: modelDoneAt - roundStart,
            roundMs: Date.now() - roundStart,
            sinceRequestMs: Date.now() - requestStartedAt,
            stopReason: nonStreamStopReason ?? null,
            tools: [],
          });
        }
        await cb(streamedText, {
          ...(nonStreamStopReason ? { stopReason: nonStreamStopReason } : {}),
          inputTokens: isTerminalTurn ? accumInputTokens + (usage?.input_tokens || 0) : 0,
          outputTokens: isTerminalTurn ? accumOutputTokens + (usage?.output_tokens || 0) : 0,
          toolsUsed: toolsUsed,
          ...(isTerminalTurn
            ? {
                ...reasoningSoFar(usage),
                // Accumulated across tool turns: the provider bills cache per API call.
                cacheReadInputTokens: totalCacheTokens(accumCacheReadTokens, usageWithCacheNS?.cache_read_input_tokens),
                cacheCreationInputTokens: totalCacheTokens(
                  accumCacheWriteTokens,
                  usageWithCacheNS?.cache_creation_input_tokens
                ),
                turnUsage: appendAnthropicTurn(accumTurnUsage, usageWithCacheNS),
              }
            : {}),
          ...(isTerminalTurn && usingResponseFormatToolUse ? { responseFormatMode: 'tool_use' as const } : {}),
          ...(isTerminalTurn && usingResponseFormatNative ? { responseFormatMode: 'native' as const } : {}),
          ...(isTerminalTurn && usingResponseFormatPrompt ? { responseFormatMode: 'best-effort' as const } : {}),
        });
        retrySignal?.throwIfAborted();

        // If there are tool calls, execute them and continue the conversation
        if (func.some(f => f && f.name)) {
          // Log tool calls requested by model (non-streaming path)
          const toolCallNames = func.filter(t => t?.name).map(t => t.name);
          this.logger.info('[Tool Execution] Model requested tool calls (non-streaming)', {
            model,
            toolCallCount,
            toolsRequested: toolCallNames,
            toolCount: toolCallNames.length,
            messageCountBefore: messages.length,
          });

          // Check if we should execute tools or just report them
          if (options.executeTools !== false) {
            // Resolve which tools are executable
            type ResolvedTool = {
              id: string;
              name: string;
              parameters: string;
              parsedParams: Record<string, unknown>;
              toolFn: (params: Record<string, unknown>) => Promise<{ toString(): string }>;
              isMcpTool: boolean;
            };
            const resolvedTools: ResolvedTool[] = [];
            for (const tool of func) {
              if (!tool || !tool.name) continue;
              const { id, name } = tool;
              const parameters = tool.parameters || '{}';
              const toolDef = options.tools?.find(t => t.toolSchema.name === name);
              const toolFn = toolDef?.toolFn;
              const isMcpTool = toolDef?._isMcpTool ?? false;

              if (!toolFn) {
                this.logger.warn('[Tool Execution] Tool function not found (non-streaming)', {
                  model,
                  toolName: name,
                  availableTools: options.tools?.map(t => t.toolSchema.name) || [],
                });
                continue;
              }

              const parsedParams = this.tryParseToolParams(
                parameters,
                { id, name, model, isMcpTool, streaming: false },
                messages
              );
              if (!parsedParams) {
                // Non-streaming twin of the streaming site above.
                recordToolResult(
                  toolsUsed,
                  { id, name },
                  'Error: Tool parameters were corrupted due to a stream interruption. Please retry.',
                  false
                );
                continue;
              }

              resolvedTools.push({ id: id ?? '', name, parameters, parsedParams, toolFn, isMcpTool });
            }

            // Execute tools - parallel by default, sequential when opted out
            const parallelEnabled = options.parallelToolExecution !== false;

            type ToolPayloadNS = {
              id: string;
              name: string;
              parameters: string;
              isMcpTool: boolean;
              result: { toString(): string };
              durationMs: number;
            };

            this.logger.info('[Tool Execution] Executing tools (non-streaming)', {
              model,
              mode: parallelEnabled && resolvedTools.length > 1 ? 'parallel' : 'sequential',
              toolCallIteration: toolCallCount + 1,
              toolNames: resolvedTools.map(t => t.name),
            });

            const batchOutcomesNS = await executeToolsBatch<ToolPayloadNS>(
              resolvedTools.map(({ id, name, parameters, parsedParams, toolFn, isMcpTool }) => async () => {
                this.logger.info('[Tool Execution] Executing tool (non-streaming)', {
                  model,
                  toolName: name,
                  isMcpTool,
                  toolCallIteration: toolCallCount + 1,
                  parameterKeys: Object.keys(parsedParams),
                });
                const toolStartTime = Date.now();
                try {
                  const result = await toolFn(parsedParams);
                  return { id, name, parameters, isMcpTool, result, durationMs: Date.now() - toolStartTime };
                } catch (error) {
                  throw tagToolDuration(error, Date.now() - toolStartTime);
                }
              }),
              { parallel: parallelEnabled, maxConcurrency: options.maxParallelTools }
            );

            // Map batch outcomes back to tool metadata for injection
            type ToolOutcomeNS =
              | {
                  ok: true;
                  id: string;
                  name: string;
                  parameters: string;
                  isMcpTool: boolean;
                  result: { toString(): string };
                  durationMs: number;
                }
              | { ok: false; id: string; name: string; parameters: string; error: unknown; durationMs?: number };

            const outcomesNS: ToolOutcomeNS[] = batchOutcomesNS.map((outcome, i) =>
              outcome.ok
                ? { ok: true as const, ...outcome.result }
                : {
                    ok: false as const,
                    id: resolvedTools[i].id,
                    name: resolvedTools[i].name,
                    parameters: resolvedTools[i].parameters,
                    error: outcome.error,
                    durationMs: readToolDuration(outcome.error),
                  }
            );

            // See the streaming branch above for why the shared artifactGuard exists.
            const inheritedArtifactGuard = options._internal?.artifactGuard;
            let artifactGuard = inheritedArtifactGuard;

            // Inject results in original order (required by Anthropic API)
            for (const outcome of outcomesNS) {
              // Anthropic API requires a tool_use_id; generate a fallback if the model omitted one.
              // Other backends (OpenAI, xAI, etc.) always receive IDs from their APIs.
              const toolId = outcome.id || crypto.randomUUID();
              if (outcome.ok) {
                const resultStr = outcome.result.toString();

                this.logger.info('[Tool Execution] Tool completed successfully (non-streaming)', {
                  model,
                  toolName: outcome.name,
                  isMcpTool: outcome.isMcpTool,
                  durationMs: outcome.durationMs,
                  resultLength: resultStr.length,
                });

                let thisToolHadArtifact = false;

                // For tools that return artifacts (like recharts), stream the result directly
                await handleToolResultStreaming(
                  outcome.name,
                  outcome.result,
                  async (results, artifactInfo) => {
                    thisToolHadArtifact = true;
                    if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(cb);
                    await artifactGuard.emitArtifact(results, { toolsUsed, ...artifactInfo });
                  },
                  declaredArtifactType(options.tools, outcome.name)
                );

                // Strip artifact markup from every tool result, not only the ones that streamed,
                // so the model never sees the markup it could echo into its final reply.
                const sanitizedResult = stripToolArtifactMarkup(
                  resultStr,
                  thisToolHadArtifact ? ARTIFACT_DELIVERED_PLACEHOLDER : ARTIFACT_REMOVED_PLACEHOLDER
                );

                recordToolResult(
                  toolsUsed,
                  { id: outcome.id, name: outcome.name },
                  sanitizedResult,
                  true,
                  outcome.durationMs
                );

                this.pushToolMessages(
                  messages,
                  { id: toolId, name: outcome.name, parameters: outcome.parameters },
                  sanitizedResult
                );
              } else {
                if (outcome.error instanceof PermissionDeniedError) throw outcome.error;

                const errorMessage = outcome.error instanceof Error ? outcome.error.message : 'Unknown error';
                this.logger[toolFailureLogLevel(outcome.error)]('[Tool Execution] Tool failed (non-streaming)', {
                  model,
                  toolName: outcome.name,
                  error: errorMessage,
                });

                // Strip too - matches the success path above (openaiBackend does the same for
                // its error branch) so an error message can't carry echoable artifact markup.
                const observation = stripToolArtifactMarkup(
                  `Error processing ${outcome.name} tool: ${errorMessage}`,
                  ARTIFACT_REMOVED_PLACEHOLDER
                );
                recordToolResult(
                  toolsUsed,
                  { id: outcome.id, name: outcome.name },
                  observation,
                  false,
                  outcome.durationMs
                );
                this.pushToolMessages(
                  messages,
                  { id: toolId, name: outcome.name, parameters: outcome.parameters },
                  observation
                );
              }
            }

            logToolRound(this.logger, {
              model,
              round: toolCallCount,
              msToFirstChunk: null,
              modelMs: modelDoneAt - roundStart,
              roundMs: Date.now() - roundStart,
              sinceRequestMs: Date.now() - requestStartedAt,
              stopReason: nonStreamStopReason ?? null,
              tools: summarizeToolOutcomes(outcomesNS),
            });

            if (shouldEndTurnAfterTools(toolCallNames, options.tools, streamedText.join(''))) {
              this.logger.info('[Tool Execution] Ending turn: answer already sent, only end-of-turn tools ran', {
                model,
                toolsExecuted: toolCallNames,
              });
              // The cb above emitted 0 tokens for this tool turn, so this is the terminal total.
              await (artifactGuard?.callback ?? cb)([], {
                toolsUsed,
                inputTokens: accumInputTokens + (usage?.input_tokens || 0),
                outputTokens: accumOutputTokens + (usage?.output_tokens || 0),
                ...reasoningSoFar(usage),
                cacheReadInputTokens: totalCacheTokens(accumCacheReadTokens, usageWithCacheNS?.cache_read_input_tokens),
                cacheCreationInputTokens: totalCacheTokens(
                  accumCacheWriteTokens,
                  usageWithCacheNS?.cache_creation_input_tokens
                ),
                turnUsage: appendAnthropicTurn(accumTurnUsage, usageWithCacheNS),
                stopReason: 'tool_use',
              });
              if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
              return;
            }

            // Log before recursive call
            this.logger.info('[Tool Execution] Making recursive call after tool execution (non-streaming)', {
              model,
              toolCallIteration: toolCallCount + 1,
              messageCountAfter: messages.length,
              toolsExecuted: func.filter(t => t?.name).map(t => t.name),
              totalToolsUsed: toolsUsed.length,
            });

            // Add newline separator before recursive call to ensure proper markdown rendering
            await cb(['\n\n'], { toolsUsed });

            // Keep tools available for all tool types to enable chaining
            // The MAX_TOOL_CALLS limit prevents infinite loops
            // Carry this turn's tokens forward so the terminal recursive call
            // emits the full multi-turn billable total to cb.
            await this.complete(
              model,
              messages,
              {
                ...options,
                // First-turn-only tool_choice: after tools run, let the model synthesize.
                tool_choice: 'auto',
                _internal: {
                  ...options._internal, // Preserve enableIdleTimeout, idleTimeoutMs
                  toolCallCount: toolCallCount + 1,
                  accumInputTokens: accumInputTokens + (usage?.input_tokens || 0),
                  accumOutputTokens: accumOutputTokens + (usage?.output_tokens || 0),
                  // Cache tokens are billed per API call - accumulate like input/output.
                  accumCacheReadTokens: accumCacheReadTokens + (usageWithCacheNS?.cache_read_input_tokens || 0),
                  accumCacheWriteTokens: accumCacheWriteTokens + (usageWithCacheNS?.cache_creation_input_tokens || 0),
                  accumTurnUsage: appendAnthropicTurn(accumTurnUsage, usageWithCacheNS),
                  accumReasoningTokens: addReasoningTokens(accumReasoningTokens, reasoningTokensFromUsage(usage)),
                  artifactGuard,
                },
              },
              artifactGuard?.callback ?? cb,
              toolsUsed
            );

            // See the streaming branch above for why only a guard this level created is flushed.
            if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
          } else {
            // New behavior: just pass tool calls through callback, don't execute
            // Include thinking blocks for Anthropic extended thinking
            const thinkingBlocks = this.getThinkingBlocks();
            this.logger.debug(
              `[Tool Execution] executeTools=false, passing tool calls to callback with ${thinkingBlocks?.length || 0} thinking blocks`
            );
            recordToolCalls();
            // Terminal leaf - emit accumulated total plus this turn's tokens.
            // The cb above (gated on isTerminalTurn) already emitted this
            // turn's tokens to streamedText for the executeTools=true branch and
            // emitted 0 for the executeTools=false branch (func has names), so
            // it is safe to emit the accumulated total here without double-counting.
            await cb([null], {
              inputTokens: accumInputTokens + (usage?.input_tokens || 0),
              outputTokens: accumOutputTokens + (usage?.output_tokens || 0),
              ...reasoningSoFar(usage),
              cacheReadInputTokens: totalCacheTokens(accumCacheReadTokens, usageWithCacheNS?.cache_read_input_tokens),
              cacheCreationInputTokens: totalCacheTokens(
                accumCacheWriteTokens,
                usageWithCacheNS?.cache_creation_input_tokens
              ),
              turnUsage: appendAnthropicTurn(accumTurnUsage, usageWithCacheNS),
              toolsUsed,
              thinking: thinkingBlocks,
            });
          }
          return; // Exit after handling tools
        }
      }
    } catch (error) {
      // Strict mode can reject a schema the unconstrained path accepts. Retried once with strict off; the
      // retry's own error surfaces as-is.
      const sentStrictSchema =
        !!apiParams.output_config?.format || !!apiParams.tools?.some(tool => 'strict' in tool && tool.strict === true);
      if (
        toolCallCount === 0 &&
        !options._internal?.evaluation &&
        !retrySignal &&
        !requestAccepted &&
        !options._internal?.strictSchemaRetried &&
        sentStrictSchema &&
        isStrictSchemaRejection(error)
      ) {
        this.logger.warn('[AnthropicBackend] Schema rejected under strict mode; retrying once with strict off', {
          model,
          anthropicMessage: error instanceof Error ? error.message : undefined,
        });
        const relaxed = withStrictOff(options);
        await this.complete(
          model,
          messages,
          { ...relaxed, _internal: { ...relaxed._internal, strictSchemaRetried: true } },
          cb,
          toolsUsed
        );
        return;
      }
      // Emit CloudWatch metric for rate limit errors (after SDK exhausts retries)
      if (error instanceof RateLimitError) {
        // Determine feature area and request type for ops visibility
        const mcpTools = options.tools?.filter((t: ICompletionOptionTools) => t._isMcpTool) || [];
        const builtInTools = options.tools?.filter((t: ICompletionOptionTools) => !t._isMcpTool) || [];
        const hasMcpTools = mcpTools.length > 0;
        const hasBuiltInTools = builtInTools.length > 0;

        // Determine feature area
        let featureArea = 'chat'; // default
        if (hasMcpTools && !hasBuiltInTools) {
          featureArea = 'mcp-tools';
        } else if (hasMcpTools && hasBuiltInTools) {
          featureArea = 'mcp-tools+built-in';
        } else if (hasBuiltInTools) {
          featureArea = 'built-in-tools';
        }

        // Determine request type based on tool call iteration
        let requestType = 'initial-chat';
        if (toolCallCount > 0) {
          requestType = `tool-continuation-${toolCallCount}`;
        } else if (options.tools?.length) {
          requestType = 'initial-with-tools';
        }

        this.logger.error('[AnthropicBackend] Rate limit error after all retries exhausted', {
          model,
          status: error.status,
          // The logger reserves `message` for the log line itself, so Anthropic's text goes elsewhere
          anthropicMessage: error.message,
          requestID: error.requestID,
          errorType: (error.error as { error?: { type?: string } } | undefined)?.error?.type,
          headers: pickRateLimitHeaders(error.headers as Parameters<typeof pickRateLimitHeaders>[0]),
          // Context for ops
          featureArea,
          requestType,
          toolCallIteration: toolCallCount,
          toolsUsedSoFar: toolsUsed.map(t => t.name),
          availableToolCount: options.tools?.length || 0,
          mcpToolCount: mcpTools.length,
          mcpToolNames: mcpTools.map((t: ICompletionOptionTools) => t.toolSchema.name).slice(0, 10),
          builtInToolCount: builtInTools.length,
          builtInToolNames: builtInTools.map((t: ICompletionOptionTools) => t.toolSchema.name).slice(0, 10),
          messageCount: messages.length,
        });
        // Fire and forget - don't block on metrics
        this.emitRateLimitMetric(model, featureArea).catch(() => {});
      } else {
        this.logger.debug('Error in complete:', error);
      }
      throw error;
    }
  }

  formatTools(tools: ICompletionOptionTools[] = [], providerTools: ToolSearchServerTool[] = []) {
    const customTools = sortToolsForStableCacheKey(tools).map(tool => {
      const { parameters, ...rest } = tool.toolSchema;
      // A caller's `strict` (usually an OpenAI flag) is dropped: Anthropic 400s strict on any object not
      // closed with additionalProperties: false. markToolStrict re-adds it where the schema qualifies and
      // the caller did not set it false.
      delete rest.strict;
      return {
        ...rest,
        input_schema: parameters,
      };
    });
    return [...customTools, ...providerTools];
  }

  /**
   * Attempt to parse tool parameters JSON. On failure, logs the error and pushes
   * a descriptive error as the tool result so the model can retry.
   * Returns parsed params on success, or null to signal the caller should skip execution.
   */
  private tryParseToolParams(
    parameters: string,
    context: { id: string | undefined; name: string; model: string; isMcpTool: boolean; streaming: boolean },
    messages: IMessage[]
  ): Record<string, unknown> | null {
    try {
      return JSON.parse(parameters);
    } catch (parseError) {
      const label = context.streaming ? 'streaming' : 'non-streaming';
      this.logger.error(`[Tool Execution] Invalid tool parameters - skipping execution (${label})`, {
        model: context.model,
        toolName: context.name,
        isMcpTool: context.isMcpTool,
        parameterLength: parameters.length,
        errorType: parseError instanceof Error ? parseError.name : 'UnknownError',
      });
      // Defensive fallback ID - Anthropic's ToolUseBlock always provides `id`,
      // but we guard against edge cases like partial stream data.
      const toolId = context.id || `tool_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
      this.pushToolMessages(
        messages,
        { id: toolId, name: context.name, parameters: '{}' },
        `Error: Tool parameters were corrupted due to a stream interruption. Please retry.`
      );
      return null;
    }
  }

  pushToolMessages(messages: IMessage[], tool: IChoiceEndToolUse['tool'], result: string, thinkingBlocks?: unknown[]) {
    const replaysAssistantContent =
      this.lastAssistantContent.length > 0 &&
      (this.isThinkingEnabled || this.lastAssistantContent.some(isProviderBlock));
    const toolResult = { type: 'tool_result' as const, tool_use_id: tool.id, content: result };
    const previousTurn = messages[messages.length - 2];
    const previousResults = messages[messages.length - 1];
    // A parallel call's result joins the turn already replayed for its sibling: replaying the
    // assistant content again would repeat every tool_use (and server block) in it.
    if (
      replaysAssistantContent &&
      previousTurn?.content === (this.lastAssistantContent as unknown) &&
      previousResults?.role === 'user' &&
      Array.isArray(previousResults.content)
    ) {
      (previousResults.content as unknown[]).push(toolResult);
      return;
    }

    // Replay the original assistant content when thinking is on or it carries server tool blocks
    if (replaysAssistantContent) {
      // Include ALL content blocks, in order: thinking (with signature), text, server blocks, tool_use.
      // When thinking is enabled, Anthropic API REQUIRES assistant messages with tool_use
      // to start with a thinking block. The signature field is cryptographic but must be
      // passed back unmodified for validation.
      // See: https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking
      messages.push({
        role: 'assistant',
        // SDK ContentBlock[] -> internal MessageContent at this boundary (the two
        // thinking-block shapes differ structurally but are wire-compatible).
        content: this.lastAssistantContent as unknown as IMessage['content'],
      });

      this.logger.debug(
        `[AnthropicBackend] Including ${this.lastAssistantContent.length} original content blocks in assistant message`
      );
    } else if (thinkingBlocks && thinkingBlocks.length > 0) {
      // Thinking blocks passed explicitly (e.g., from ReActAgent which uses executeTools: false)
      let parsedInput: Record<string, unknown>;
      try {
        parsedInput = JSON.parse(tool.parameters || '{}');
      } catch (parseError) {
        this.logger.warn('[AnthropicBackend] Failed to parse tool parameters in pushToolMessages, using empty object', {
          toolName: tool.name,
          parametersPreview: (tool.parameters || '').substring(0, 100),
          errorType: parseError instanceof Error ? parseError.name : 'UnknownError',
        });
        parsedInput = {};
      }
      messages.push({
        role: 'assistant',
        content: [
          ...(thinkingBlocks as Array<{ type: 'thinking'; thinking: string; signature: string }>),
          {
            type: 'tool_use' as const,
            id: tool.id,
            name: tool.name,
            input: parsedInput,
          },
        ],
      });

      this.logger.debug(
        `[AnthropicBackend] Including ${thinkingBlocks.length} explicit thinking blocks in assistant message`
      );
    } else {
      // Fallback for non-thinking models or when content wasn't preserved
      let parsedInput: Record<string, unknown>;
      try {
        parsedInput = JSON.parse(tool.parameters || '{}');
      } catch (parseError) {
        this.logger.warn('[AnthropicBackend] Failed to parse tool parameters in pushToolMessages, using empty object', {
          toolName: tool.name,
          parametersPreview: (tool.parameters || '').substring(0, 100),
          errorType: parseError instanceof Error ? parseError.name : 'UnknownError',
        });
        parsedInput = {};
      }
      // Only the first tool_use of a round carries the text: later ones are parallel siblings.
      const preToolText = replayableText(this.pendingPreToolText);
      this.pendingPreToolText = undefined;
      messages.push({
        role: 'assistant',
        content: [
          ...(preToolText ? [{ type: 'text' as const, text: preToolText }] : []),
          {
            type: 'tool_use',
            id: tool.id,
            name: tool.name,
            input: parsedInput,
          },
        ],
      });
    }

    messages.push({ role: 'user', content: [toolResult] });
  }

  replaceLastToolResultObservation(messages: IMessage[], toolCallId: string, newObservation: string): void {
    replaceLastToolResultObservationCanonical(messages, toolCallId, newObservation);
  }

  getLatestToolCallId(messages: IMessage[], toolName: string): string | undefined {
    return getLatestToolCallIdCanonical(messages, toolName);
  }

  /**
   * Sanitize message content to remove empty/whitespace-only text blocks.
   * Anthropic API rejects "text content blocks must contain non-whitespace text"
   */
  private sanitizeMessageContent(message: IMessage): IMessage | null {
    // Handle string content - check for empty/whitespace-only
    if (typeof message.content === 'string') {
      const trimmed = message.content.trim();
      if (!trimmed) {
        return null; // Mark for removal
      }
      return message;
    }

    // Handle array content - filter out empty text blocks
    if (Array.isArray(message.content)) {
      const sanitizedContent = message.content
        .map(block => {
          // For text blocks, check if text is empty/whitespace-only
          if (block.type === 'text') {
            const text = block.text || '';
            if (!text.trim()) {
              return null; // Mark for removal
            }
          }
          return block;
        })
        .filter(block => block !== null);

      // If array is now empty, mark message for removal
      if (sanitizedContent.length === 0) {
        return null;
      }

      return { ...message, content: sanitizedContent };
    }

    return message;
  }

  /**
   * Removes system messages except tool changes, blank content, and duplicate adjacent turns.
   */
  private filterRelevantMessages(messages: IMessage[]): IMessage[] {
    const formattedMessages = messages
      .filter(m => m.role !== 'system' || isToolChangeMessage(m))
      .map(m => this.sanitizeMessageContent(m))
      .filter((m): m is IMessage => m !== null)
      .reduce((cur, value, index, array) => {
        const previousMessage = cur[cur.length - 1];
        const isLastMessage = index === array.length - 1;

        // Check if the previous message has the same role as the current message
        if (previousMessage && value.role === previousMessage.role) {
          // For consecutive messages of the same role, only merge if not the last message
          // This prevents the current user question from being merged and delayed
          if (isLastMessage && value.role === 'user') {
            // Always push the last user message as a separate message
            cur.push(value);
            return cur;
          }
        }

        // Check if the previous message has the same role as the current message
        if (previousMessage && value.role === previousMessage.role) {
          // if the previous message is the same
          // then skip the current message
          if (previousMessage.content === value.content) {
            return cur;

            // if the previous messate content is a text
            // then convert the content to an array of text
          } else if (!Array.isArray(previousMessage.content)) {
            if (typeof previousMessage.content === 'string' && previousMessage.content.trim() === '') {
              return cur;
            }

            // Only merge if current value.content is also a string (not an array with images)
            if (typeof value.content !== 'string') {
              cur.push(value);
              return cur;
            }

            cur[cur.length - 1].content = [
              { type: 'text', text: previousMessage.content },
              {
                type: 'text',
                text: value.content,
              },
            ];

            // if not
            // then add the current message to the previous message content
          } else {
            // Only merge if current value.content is a string (not an array with images)
            if (typeof value.content !== 'string') {
              cur.push(value);
              return cur;
            }

            if (value.content.trim() === '') {
              return cur;
            }

            const content = cur[cur.length - 1].content as MessageContentText[];
            if (content.some(c => c.type === 'text')) {
              return cur;
            }
            cur[cur.length - 1].content = [...content, { type: 'text', text: value.content }];
          }

          return cur;
        }

        // Skip empty messages
        if (typeof value.content === 'string' && value.content.trim() === '') {
          return cur;
        }

        // Push the message if the role is different
        cur.push(value);

        return cur;
      }, [] as IMessage[]);

    return formattedMessages;
  }

  /**
   * Messages with `system` role are not supported in Anthropic API.
   * So we have to consolidate all system messages into a single message
   * and pass it as a parameter to the API.
   */
  private consolidateSystemMessages(messages: IMessage[]): string | undefined {
    const systemMessages = messages.filter(m => m.role === 'system' && !isToolChangeMessage(m));
    if (systemMessages.length === 0) return undefined;

    // Array-valued content must go through systemContentToText: a bare join coerces
    // each block with String(), producing "[object Object]" in the prompt.
    return systemMessages
      .map(m => systemContentToText(m.content))
      .filter(text => text.trim() !== '')
      .join('\n');
  }

  private isToolUseEvent(event: unknown): event is ToolUseEvent {
    return (
      typeof event === 'object' &&
      event !== null &&
      'type' in event &&
      event.type === 'tool_use' &&
      'name' in event &&
      'input' in event &&
      'id' in event
    );
  }
}

function markerAt(index: number, text: string): string[] {
  const frame: string[] = [];
  frame[index] = text;
  return frame;
}

// Replayed verbatim and surfaced to the caller, never executed.
function isProviderBlock(block: { type?: string } | null | undefined): boolean {
  return !!block?.type && TOOL_SEARCH_BLOCK_TYPES.has(block.type);
}

export const extractThinkContent = (reply: string, isStreaming?: boolean): string[] => {
  // Extract content between a single pair of think tags
  const startTag = '<think>';
  const endTag = '</think>';
  const startIndex = reply.indexOf(startTag);

  if (startIndex === -1) return [];

  const endIndex = reply.indexOf(endTag, startIndex);
  const content =
    endIndex === -1
      ? reply.substring(startIndex + startTag.length) // Still streaming
      : reply.substring(startIndex + startTag.length, endIndex);

  // Split by lines and filter empty ones
  return content
    .split(/\n+/)
    .map(line => line.trim())
    .filter(Boolean);
};
