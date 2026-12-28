import {
  assertMeasuredProviderUsage,
  getAbortAwareRetrySignal,
  reportUsageOnAbort,
  retryAbortAware,
} from './abortAwareRetry';
import {
  BadRequestError,
  EmptyConversationError,
  ChatModels,
  IMessage,
  ImageModels,
  ModelBackend,
  PermissionDeniedError,
  FIXED_TEMPERATURE_MODELS,
  MIN_OUTPUT_TOKENS,
  RESPONSES_API_TOOL_MODELS,
  SpeechToTextModels,
  type ModelInfo,
  type ReasoningEffort,
  type CacheUsageStats,
  type ToolStarted,
} from '@bike4mind/common';
import { stripToolDependentMessages } from './toolPairingUtils';
import { assertEvaluationTextWire, assertEvaluationWireBound } from './evaluationTextWire';
import { matchesOpenAIResponseModel } from './openaiModelIdentity';
import { reconcileAfterDispatch } from './evaluationReconcile';
import { appendCacheInclusiveTurn, cachedTokensFromUsage, splitCacheInclusiveInput } from './cacheInclusiveUsage';
import { addReasoningTokens, reasoningTokensField, reasoningTokensFromUsage } from './reasoningTokens';
import OpenAI from 'openai';
import { providerFetchOptions } from './providerDispatcher';
import { ChatCompletionChunk, ChatCompletionCreateParams } from 'openai/resources/chat/completions';
import type {
  Response as OpenAIResponse,
  ResponseCreateParamsStreaming,
  ResponseInputItem,
  ResponseInputMessageContentList,
  ResponseOutputItem,
  Tool as ResponsesTool,
} from 'openai/resources/responses/responses';
import { Stream } from 'openai/streaming';
import { Logger } from '@bike4mind/observability';
import { WorkloadIdentityAuth } from 'openai/auth/workload-identity-auth';
import { normalizeProviderCredential, type ProviderCredentialSpec } from './providerAuth';
import { resolveCredentialBeforeSend } from './providerCredentialResolution';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { OpenAiNativeUsageCapture, type OpenAiNativeCaptureContext } from './openaiNativeUsageCapture';
import { executeToolsBatch, shouldEndTurnAfterTools, toolFailureLogLevel } from './executeToolsBatch';
import { attachPreToolText } from './replayPreToolText';
import { logToolRound, summarizeToolOutcomes } from './toolRoundTiming';
import { recordToolResult, type RecordableToolUse } from './recordToolResult';
import {
  CompletionInfo,
  DEFAULT_MAX_TOOL_CALLS,
  IChoiceEndToolUse,
  ICompletionBackend,
  ICompletionOptionTools,
  ICompletionOptions,
  replaceLastToolResultObservationOpenAI,
  getLatestToolCallIdOpenAI,
  type TurnStreamEventKind,
} from './backend';
import {
  declaredArtifactType,
  handleToolResultStreaming,
  createRecursiveArtifactGuard,
  stripUnstreamedToolResult,
} from './toolStreamingHelper';
import { DispatchModel } from './dispatchModel';
import { openAIEffortIncompatibleWithTools, supportsOpenAIReasoningEffort } from './openaiReasoning';
import { convertMessagesToOpenAIFormat } from './messageFormatConverter';
import { getCachingAdapter, logCacheStats } from './caching/adapters';
import {
  withRetry,
  isUserInitiatedAbort,
  isRetryableError,
  stripToolArtifactMarkup,
  hasDeliverablePinnedArtifact,
  ARTIFACT_DELIVERED_PLACEHOLDER,
  ARTIFACT_REMOVED_PLACEHOLDER,
} from '@bike4mind/common';
import { normalizeOpenAIFinishReason, normalizeOpenAIResponsesStopReason } from './stopReason';
import { appendIdentityReminder, buildIdentityReminder, shouldOmitIdentityReminder } from './identityReminder';
import { meteredFetch, type ThinkingPace } from './thinkingMeter';
import { exchangeFetch, selectedWifTokenSource, subjectTokenSource } from './wifTokenSource';

/**
 * OpenAI streams nothing while a model reasons. Measured from `response.created` to the first text, the
 * slowest model ran at 34 tokens a second.
 */
const RESPONSES_THINKING_PACE: ThinkingPace = { tokensPerSecond: 30, from: 'stream', overheadMs: 1_500 };
/** Chat completions send not even headers until the answer starts, so the clock covers connecting too. */
const CHAT_THINKING_PACE: ThinkingPace = { tokensPerSecond: 30, from: 'request', overheadMs: 3_000 };

/** An unset effort is the model's own default, which may be no reasoning at all. */
const thinksBeforeAnswering = (effort: string | null | undefined): boolean => !!effort && effort !== 'none';

// Type for the reasoning_effort parameter that can be added to ChatCompletionCreateParams
// OpenAI API expects reasoning_effort as a top-level string, not a nested object
type ReasoningParameter = {
  reasoning_effort?: ReasoningEffort;
};

const O1_MODELS: string[] = [
  ChatModels.O1_PREVIEW,
  ChatModels.O1_MINI,
  ChatModels.O1,
  ChatModels.O3_MINI,
  ChatModels.O3,
  ChatModels.O4_MINI,
];

const GPT5_MODELS: string[] = [ChatModels.GPT5, ChatModels.GPT5_2025_08_07, ChatModels.GPT5_MINI, ChatModels.GPT5_NANO];

const GPT5_1_MODELS: string[] = [ChatModels.GPT5_1];

const GPT5_2_MODELS: string[] = [ChatModels.GPT5_2, ChatModels.GPT5_2_CHAT_LATEST];

const GPT5_4_MODELS: string[] = [
  ChatModels.GPT5_4,
  ChatModels.GPT5_4_MINI,
  ChatModels.GPT5_4_MINI_2026_03_17,
  ChatModels.GPT5_4_NANO,
];

const GPT5_5_MODELS: string[] = [ChatModels.GPT5_5];

const GPT5_6_MODELS: string[] = [ChatModels.GPT5_6_SOL, ChatModels.GPT5_6_LUNA, ChatModels.GPT5_6_TERRA];

const GPT6_MODELS: string[] = [
  ChatModels.GPT6_2_ASTRA,
  ChatModels.GPT6_2_SOL,
  ChatModels.GPT6_1_TERRA,
  ChatModels.GPT6_LUNA,
];

// Map complexity to reasoning effort.
// Supported values: 'none', 'low', 'medium', 'high', 'xhigh'
// 'minimal' is NOT supported by the Chat Completions API
const effortMap = {
  simple: 'low',
  contextual: 'low',
  complex: 'medium',
} as const;

const effortMap_GPT5_1_2 = {
  simple: 'low',
  contextual: 'low',
  complex: 'medium',
} as const;

/**
 * Trusted constructor sentinel meaning "authenticate through OpenAI workload identity federation": the client is
 * built from OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID and OPENAI_WIF_AUDIENCE, with
 * the subject token from the PROVIDER_WIF_TOKEN_SOURCE source (see wifTokenSource).
 */
export const OPENAI_FEDERATED_KEY = Symbol('OPENAI_FEDERATED_KEY');

/** A token is exchanged again up front, before the call is sent, once less than this is left. */
export const MIN_FEDERATED_TOKEN_LIFETIME_MS = 120_000;

/**
 * A retry inside one call reuses the call's token while at least this is left. Past it (a long
 * call that is then retried) the retry exchanges again inside the request, as the SDK's own
 * lazy exchange did; a failure there fails that attempt, never switches credential.
 */
const RETRY_TOKEN_MARGIN_MS = 30_000;

type IssuedToken = { value: string; expiresAt: number };

/** Exchanged OpenAI access tokens, with their expiry tracked from each exchange response. */
class FederatedOpenAIToken {
  private readonly auth: WorkloadIdentityAuth;
  private expiresAt = 0;
  private refreshing?: Promise<string>;

  constructor(config: ConstructorParameters<typeof WorkloadIdentityAuth>[0]) {
    this.auth = new WorkloadIdentityAuth(config, this.trackingFetch);
  }

  /** A token with at least MIN_FEDERATED_TOKEN_LIFETIME_MS left, exchanging again when below. */
  async fresh(): Promise<IssuedToken> {
    const value = await this.freshValue();
    return { value, expiresAt: this.expiresAt };
  }

  private freshValue(): Promise<string> {
    if (this.expiresAt - Date.now() >= MIN_FEDERATED_TOKEN_LIFETIME_MS) return this.auth.getToken();
    this.refreshing ??= (async () => {
      try {
        this.auth.invalidateToken();
        return await this.auth.getToken();
      } finally {
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }

  invalidate(): void {
    this.expiresAt = 0;
    this.auth.invalidateToken();
  }

  // Reads `expires_in` the way WorkloadIdentityAuth does (default 3600 s), timed slightly earlier.
  private readonly trackingFetch: typeof fetch = async (input, init) => {
    const issuedAt = Date.now();
    const response = await exchangeFetch(input, init);
    if (response.ok) {
      const body: unknown = await response
        .clone()
        .json()
        .catch(() => undefined);
      const expiresIn =
        typeof body === 'object' && body !== null && 'expires_in' in body && typeof body.expires_in === 'number'
          ? body.expires_in
          : 3600;
      this.expiresAt = issuedAt + expiresIn * 1000;
    }
    return response;
  };
}

type FederatedOpenAI = { client: OpenAI; token: FederatedOpenAIToken };

// One client per config so its exchanged-token cache outlives the per-request backend.
const federatedOpenAIClients = new Map<string, FederatedOpenAI>();

// The token the in-flight complete() call resolved before sending; see federatedOpenAIClient.
const callToken = new AsyncLocalStorage<IssuedToken>();

/**
 * The client authenticates through a function `apiKey` rather than the SDK's `workloadIdentity`
 * option, whose exchange runs lazily inside the request. The backend exchanges before a request
 * is sent (OpenAIBackend.clientForNextRequest) and runs the call with that token in `callToken`;
 * the SDK reads it on every attempt, exchanging again only for a retry the call's token would
 * not outlive (RETRY_TOKEN_MARGIN_MS). A 401 is not retried (the request was sent); the backend
 * drops the token so the next call exchanges again.
 *
 * The SDK stores the key on the shared client before building headers, so two concurrent calls
 * can send each other's token. Both are live tokens of this one identity, so only which of them
 * is sent can differ, never the credential kind.
 */
function federatedOpenAIClient(): FederatedOpenAI {
  const identityProviderId = process.env.OPENAI_IDENTITY_PROVIDER_ID;
  const serviceAccountId = process.env.OPENAI_SERVICE_ACCOUNT_ID;
  const audience = process.env.OPENAI_WIF_AUDIENCE;
  if (!identityProviderId || !serviceAccountId || !audience) {
    throw new Error(
      'OPENAI_IDENTITY_PROVIDER_ID, OPENAI_SERVICE_ACCOUNT_ID and OPENAI_WIF_AUDIENCE are required for federated OpenAI auth'
    );
  }
  const source = selectedWifTokenSource();
  const cacheKey = JSON.stringify([identityProviderId, serviceAccountId, audience, source]);
  let federated = federatedOpenAIClients.get(cacheKey);
  if (!federated) {
    const getSubjectToken = subjectTokenSource(source);
    const token = new FederatedOpenAIToken({
      identityProviderId,
      serviceAccountId,
      provider: { tokenType: 'jwt', getToken: () => getSubjectToken(audience) },
      // No background refresh: its failure is an unawaited rejection. FederatedOpenAIToken
      // exchanges again, on the awaited path before sending, once the token runs low.
      refreshBufferSeconds: 0,
    });
    // A function apiKey never falls back to an OPENAI_API_KEY in the environment.
    const client = new OpenAI({
      apiKey: async () => {
        const resolved = callToken.getStore();
        if (resolved === undefined)
          throw new Error('Federated OpenAI request sent without a token resolved before send');
        if (resolved.expiresAt - Date.now() >= RETRY_TOKEN_MARGIN_MS) return resolved.value;
        return (await token.fresh()).value;
      },
      fetchOptions: providerFetchOptions(),
    });
    federated = { client, token };
    federatedOpenAIClients.set(cacheKey, federated);
  }
  return federated;
}

/** Silently raises a tiny budget to OpenAI's minimum on purpose; an unset (or 0) budget stays unset. */
const floorOutputBudget = (maxTokens?: number) => (maxTokens ? Math.max(maxTokens, MIN_OUTPUT_TOKENS) : undefined);

/**
 * A Responses stream closed with no terminal event and no abort (upstream cut the connection).
 * ChatCompletionProcess maps it to the interrupted reply; partial text already reached the client.
 */
export class ResponsesStreamTruncatedError extends Error {
  constructor(model: string) {
    super(`OpenAI Responses stream for ${model} ended without a terminal response event`);
    this.name = 'ResponsesStreamTruncatedError';
  }
}

// Tools return once after a first failed round so the model can retry or route around it; a second
// failure drops them so a broken tool cannot loop to the cap. Capture `priorToolFailure` before the round runs.
function keepToolsForNextRound(
  anyMcpTool: boolean,
  priorToolFailure: boolean,
  toolsUsed: RecordableToolUse[]
): boolean {
  return anyMcpTool || (!priorToolFailure && toolsUsed.some(t => t.success === false));
}

async function consumeAbortAwareChatStream(
  stream: AsyncIterable<ChatCompletionChunk>,
  signal: AbortSignal,
  callback: (text: string[], info: CompletionInfo) => Promise<void>
): Promise<void> {
  const texts: string[] = [];
  let usage: ChatCompletionChunk['usage'];
  let stopReason: string | undefined;
  const completionInfo = (): CompletionInfo => {
    if (!usage) return stopReason ? { stopReason } : {};
    const cacheReads = cachedTokensFromUsage(usage as unknown as Record<string, unknown>);
    return {
      ...splitCacheInclusiveInput(usage.prompt_tokens, cacheReads),
      outputTokens: usage.completion_tokens,
      turnUsage: appendCacheInclusiveTurn(undefined, usage.prompt_tokens, cacheReads, usage.completion_tokens),
      ...reasoningTokensField(reasoningTokensFromUsage(usage)),
      ...(stopReason ? { stopReason } : {}),
    };
  };

  try {
    for await (const chunk of stream) {
      if (chunk.usage) usage = chunk.usage;
      for (const choice of chunk.choices) {
        stopReason = normalizeOpenAIFinishReason(choice.finish_reason) ?? stopReason;
        if (!signal.aborted && choice.delta.content) {
          texts[choice.index] = (texts[choice.index] ?? '') + choice.delta.content;
        }
      }
    }
  } catch (error) {
    if (usage) await callback([], completionInfo()).catch(() => undefined);
    throw error;
  }

  if (signal.aborted) await reportUsageOnAbort(signal, callback, usage ? completionInfo() : undefined);
  await callback(texts, completionInfo());
  signal.throwIfAborted();
}

const nativeUsageCaptureOwner = Symbol('native usage capture owner');
type NativeUsageInternal = NonNullable<ICompletionOptions['_internal']> & {
  [nativeUsageCaptureOwner]?: OpenAiNativeUsageCapture;
};

const responsesEventKind = (event: { type: string; item?: { type: string } }): TurnStreamEventKind => {
  if (event.type !== 'response.output_item.added') return 'event';
  if (event.item?.type === 'reasoning') return 'thinking';
  return event.item?.type === 'function_call' ? 'tool_call' : 'event';
};

export class OpenAIBackend implements ICompletionBackend {
  private _api: OpenAI;
  private logger: Logger;
  public currentModel: string = '';
  // Opaque, non-PII end-user identifier forwarded as `safety_identifier` so
  // OpenAI can attribute abuse to an individual user and scope enforcement to
  // them rather than the whole shared platform key. See `toProviderEndUserId`.
  private readonly _endUserId?: string;
  private readonly credential: ProviderCredentialSpec;
  // The federated client, or why it could not be built (then each request falls back).
  private federated?: FederatedOpenAI;
  private federationSetupError: unknown;
  private staticApi?: OpenAI;
  // The client the in-flight complete() call resolved; see clientForNextRequest.
  private readonly requestClient = new AsyncLocalStorage<OpenAI>();
  private readonly usageCapture = new AsyncLocalStorage<OpenAiNativeUsageCapture>();
  private readonly nativeUsageContext?: OpenAiNativeCaptureContext;

  /** The client to send on: the current call's resolved client, else the constructor's. */
  private get api(): OpenAI {
    return this.requestClient.getStore() ?? this._api;
  }
  /** Catalog view of the model being completed; see DispatchModel. */
  private readonly _dispatch = new DispatchModel();

  constructor(
    apiKey: string | typeof OPENAI_FEDERATED_KEY | ProviderCredentialSpec,
    logger?: Logger,
    endUserId?: string,
    nativeUsageContext?: OpenAiNativeCaptureContext
  ) {
    this.credential = normalizeProviderCredential(apiKey, OPENAI_FEDERATED_KEY);
    this._api = this.initialClient(this.credential);
    this.logger = logger ?? new Logger();
    this._endUserId = endUserId;
    this.nativeUsageContext = nativeUsageContext;
  }

  private initialClient(credential: ProviderCredentialSpec): OpenAI {
    if (credential.kind !== 'federated') return this.staticClient(credential.key);
    try {
      this.federated = federatedOpenAIClient();
      return this.federated.client;
    } catch (err) {
      // Without a fallback key a misconfigured federation is a hard error, as before.
      if (credential.fallbackKey === null) throw err;
      this.federationSetupError = err;
      return this.staticClient(credential.fallbackKey);
    }
  }

  private staticClient(apiKey: string): OpenAI {
    this.staticApi ??= new OpenAI({ apiKey, fetchOptions: providerFetchOptions() });
    return this.staticApi;
  }

  /** True when this backend was told to authenticate through workload identity federation. */
  private get usesFederatedCredentials(): boolean {
    return this.credential.kind === 'federated';
  }

  get supportsSingleAttempt(): boolean {
    return !this.usesFederatedCredentials;
  }

  /**
   * Fix the credential for the next request and return the client that matches it. Runs
   * before anything is sent; see ResolvedProviderCredential for why a later failure never
   * falls back. The exchange itself is forced here via the shared WorkloadIdentityAuth.
   */
  private async clientForNextRequest(signal?: AbortSignal): Promise<{ client: OpenAI; token?: IssuedToken }> {
    const federated = this.federated;
    let token: IssuedToken | undefined;
    const resolved = await resolveCredentialBeforeSend({
      provider: 'openai',
      spec: this.credential,
      setupError: this.federationSetupError,
      exchange: async () => {
        token = await federated?.token.fresh();
      },
      logger: this.logger,
      signal,
    });
    // A static or user key keeps the constructor's client; `_api` itself is never reassigned, so
    // concurrent calls on this instance each send on the client their own credential resolved.
    if (resolved.kind === 'static_fallback') return { client: this.staticClient(resolved.key) };
    if (resolved.kind !== 'federated') return { client: this._api };
    if (!federated || token === undefined) {
      throw new Error('Federated OpenAI credential resolved without a federated client');
    }
    return { client: federated.client, token };
  }

  setDispatchModel(info: ModelInfo): void {
    this._dispatch.set(info);
  }

  /**
   * Do this model's tool turns go to /v1/responses? The profile answers it for
   * a model the id arrays never heard of; without one the arrays decide, which
   * is exactly today's behavior.
   *
   * Keyed on the FIELD, not on the profile: the lenient read schema
   * (ModelRecordPatchRead) makes every profile key optional, so a sparse row
   * would otherwise read as a negative assertion and take a GPT-5 model off
   * /v1/responses. An absent key is "not stated" and falls through.
   */
  private usesResponsesToolTransport(model: string): boolean {
    const profile = this._dispatch.profileFor(model);
    if (profile?.toolTransport !== undefined) return profile.toolTransport === 'responses';
    return RESPONSES_API_TOOL_MODELS.has(model);
  }

  /** Which complexity->effort table applies (effortMap_GPT5_1_2 vs effortMap). */
  private usesGPT5EffortMap(model: string): boolean {
    const profile = this._dispatch.profileFor(model);
    if (profile?.effortMapVariant !== undefined) return profile.effortMapVariant === 'gpt5_1_2';
    return GPT5_1_MODELS.includes(model) || GPT5_2_MODELS.includes(model) || GPT5_4_MODELS.includes(model);
  }

  async getModelInfo(): Promise<ModelInfo[]> {
    // OpenAI's models.list() only returns known IDs and owners, not full model
    // info, so we hardcode the list from published stats.
    return [
      {
        id: ChatModels.GPT4_1,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-4.1',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_047_576,
        max_tokens: 32_768,
        can_stream: true,
        pricing: {
          1_047_576: {
            // $2 / 1M Input tokens, $8 / 1M Output tokens. @see https://platform.openai.com/docs/models/gpt-4.1
            input: 2 / 1_000_000,
            output: 8 / 1_000_000,
            // $0.50 / 1M cached input - 0.25x, NOT the 0.1x CACHE_READ_MULTIPLIER default.
            cache_read: 0.5 / 1_000_000,
          },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 4,
        trainingCutoff: '2024-06-01',
        description:
          'Reliable for general-purpose text generation and analysis with a standard context window, suitable for a wide range of applications.',
      },
      {
        id: ChatModels.GPT4_1_MINI,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-4.1 Mini',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_047_576,
        max_tokens: 32_768,
        can_stream: true,
        pricing: {
          1_047_576: {
            // $0.40 / 1M Input tokens, $1.60 / 1M Output tokens. @see https://platform.openai.com/docs/models/gpt-4.1-mini
            input: 0.4 / 1_000_000,
            output: 1.6 / 1_000_000,
            cache_read: 0.1 / 1_000_000, // $0.10 / 1M cached input (0.25x)
          },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 4,
        trainingCutoff: '2024-06-01',
        description:
          "OpenAI's balanced GPT-4.1 model offering optimal price-performance ratio. Ideal for tasks requiring intelligence and cost efficiency.",
      },
      {
        id: ChatModels.GPT4_1_NANO,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-4.1 Nano',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_047_576,
        max_tokens: 32_768,
        can_stream: true,
        pricing: {
          1_047_576: {
            // $0.10 / 1M Input tokens, $0.40 / 1M Output tokens. @see https://platform.openai.com/docs/models/gpt-4.1-nano
            input: 0.1 / 1_000_000,
            output: 0.4 / 1_000_000,
            cache_read: 0.025 / 1_000_000, // $0.025 / 1M cached input (0.25x)
          },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 4,
        trainingCutoff: '2024-06-01',
        deprecationDate: '2026-10-23', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          'Designed for high-volume, low-cost processing with rapid response times, ideal for budget-conscious applications.',
      },
      {
        id: ChatModels.GPT4_5_PREVIEW,
        type: 'text' as const,
        name: 'GPT-4.5 Preview',
        backend: ModelBackend.OpenAI,
        contextWindow: 128000,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          128000: { input: 75.0 / 1000000, output: 150.0 / 1000000 }, // $75 / 1M Input tokens, $150 / 1M Output tokens
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 0,
        trainingCutoff: '2023-10',
        deprecationDate: '2025-08-01', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's most advanced preview model with enhanced world knowledge and superior intent understanding. Excellent for creative tasks and complex reasoning.",
      },
      {
        id: ChatModels.O1,
        type: 'text' as const,
        name: 'O1',
        backend: ModelBackend.OpenAI,
        contextWindow: 200000,
        max_tokens: 100000,
        can_stream: true,
        pricing: {
          // $15 / 1M Input, $60 / 1M Output, $7.50 / 1M cached input (0.5x, not the 0.1x default)
          200000: { input: 15 / 1_000_000, output: 60 / 1_000_000, cache_read: 7.5 / 1_000_000 },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 0,
        deprecationDate: '2025-07-07', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's flagship reasoning model with massive 200K context window. Ideal for extensive document analysis and complex reasoning tasks.",
        isSlowModel: true,
      },
      {
        id: ChatModels.O3,
        isSuperseded: true,
        type: 'text' as const,
        name: 'O3',
        backend: ModelBackend.OpenAI,
        contextWindow: 200_000,
        max_tokens: 100_000,
        can_stream: true,
        pricing: {
          // $2 / 1M Input, $8 / 1M Output, $0.50 / 1M cached input (0.25x, not the 0.1x default)
          200000: { input: 2 / 1_000_000, output: 8 / 1_000_000, cache_read: 0.5 / 1_000_000 },
        },
        supportsVision: true,
        supportsTools: true,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 3,
        trainingCutoff: '2024-06-01',
        deprecationDate: '2026-12-11', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's O3 reasoning model with broad capabilities and up-to-date training data. Superseded by O4 Mini for most use cases.",
        isSlowModel: true,
      },
      {
        id: ChatModels.O1_PREVIEW,
        type: 'text' as const,
        name: 'O1 Preview',
        backend: ModelBackend.OpenAI,
        contextWindow: 128000,
        max_tokens: 32768,
        supportsImageVariation: false,
        can_stream: true,
        pricing: {
          200000: { input: 15 / 1000000, output: 60 / 1000000 },
        },
        supportsVision: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 1,
        deprecationDate: '2025-07-28', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's reasoning model preview with advanced problem-solving capabilities. Ideal for complex analysis and logical reasoning tasks.",
        isSlowModel: true,
      },
      {
        id: ChatModels.O1_MINI,
        type: 'text' as const,
        name: 'O1 Mini',
        backend: ModelBackend.OpenAI,
        contextWindow: 128000,
        max_tokens: 65536,
        can_stream: true,
        pricing: {
          128000: { input: 1.1 / 1000000, output: 4.4 / 1000000 }, // $1.10 / 1M Input tokens, $4.40 / 1M Output tokens
        },
        supportsVision: false,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 10,
        deprecationDate: '2025-10-27', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's cost-effective reasoning model delivering strong performance for everyday tasks and general content generation.",
        isSlowModel: true,
      },
      {
        id: ChatModels.O3_MINI,
        type: 'text',
        name: 'O3 Mini',
        backend: ModelBackend.OpenAI,
        contextWindow: 200000,
        max_tokens: 100000,
        can_stream: true,
        pricing: {
          // $1.10 / 1M Input, $4.40 / 1M Output, $0.55 / 1M cached input (0.5x, not the 0.1x default)
          200000: { input: 1.1 / 1_000_000, output: 4.4 / 1_000_000, cache_read: 0.55 / 1_000_000 },
        },
        supportsVision: false,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 3,
        deprecationDate: '2025-07-18', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's efficient O3 model with large context window. Great balance of performance and cost for extensive document processing.",
        isSlowModel: true,
      },
      {
        id: ChatModels.O4_MINI,
        type: 'text',
        name: 'O4 Mini',
        backend: ModelBackend.OpenAI,
        contextWindow: 200000,
        max_tokens: 100000,
        can_stream: true,
        can_think: true,
        pricing: {
          // $1.10 / 1M Input, $4.40 / 1M Output, $0.275 / 1M cached input (0.25x, not the 0.1x default)
          200000: { input: 1.1 / 1_000_000, output: 4.4 / 1_000_000, cache_read: 0.275 / 1_000_000 },
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 10,
        trainingCutoff: '2025-04-01',
        deprecationDate: '2026-10-23', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's compact reasoning model optimized for fast, cost-efficient performance with strong multimodal and agentic capabilities. Excellent for STEM tasks and coding.",
        isSlowModel: true,
      },

      // GPT 6 (Astra / Sol / Luna). Tiered like 5.6: the higher rate applies past 272k prompt tokens.
      {
        id: ChatModels.GPT6_2_ASTRA,
        type: 'text' as const,
        name: 'GPT-6.2 Astra',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_050_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          272_000: { input: 8.0 / 1_000_000, output: 40.0 / 1_000_000, cache_read: 0.4 / 1_000_000 },
          1_050_000: { input: 16.0 / 1_000_000, output: 60.0 / 1_000_000, cache_read: 0.8 / 1_000_000 },
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 0,
        releaseDate: '2026-11-17',
        description:
          "OpenAI's GPT-6.2 Astra - flagship of the GPT-6 family for the hardest reasoning, coding, and vision work, with a 1M+ context window and native tool use.",
      },
      {
        id: ChatModels.GPT6_2_SOL,
        type: 'text' as const,
        name: 'GPT-6.2 Sol',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_050_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          272_000: { input: 2.0 / 1_000_000, output: 10.0 / 1_000_000, cache_read: 0.1 / 1_000_000 },
          1_050_000: { input: 4.0 / 1_000_000, output: 15.0 / 1_000_000, cache_read: 0.2 / 1_000_000 },
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 1,
        releaseDate: '2026-11-17',
        description:
          "OpenAI's GPT-6.2 Sol - the everyday GPT-6 model, balancing reasoning depth, speed, and cost across a 1M+ context window with vision and tool use.",
      },
      {
        id: ChatModels.GPT6_1_TERRA,
        type: 'text' as const,
        name: 'GPT-6.1 Terra',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_050_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          // @see https://developers.openai.com/api/docs/pricing (long-context rate above 272K input tokens)
          272_000: { input: 1.0 / 1_000_000, output: 5.0 / 1_000_000, cache_read: 0.05 / 1_000_000 },
          1_050_000: { input: 2.0 / 1_000_000, output: 7.5 / 1_000_000, cache_read: 0.1 / 1_000_000 },
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 2,
        releaseDate: '2026-10-26',
        description:
          "OpenAI's GPT-6.1 Terra - the mid-priced GPT-6 model, between Sol and Luna, with reasoning, vision, and tool use across a 1M+ context window.",
      },
      {
        id: ChatModels.GPT6_LUNA,
        type: 'text' as const,
        name: 'GPT-6 Luna',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_050_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          272_000: { input: 0.1 / 1_000_000, output: 0.5 / 1_000_000, cache_read: 0.01 / 1_000_000 },
          1_050_000: { input: 0.2 / 1_000_000, output: 0.75 / 1_000_000, cache_read: 0.02 / 1_000_000 },
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 2,
        releaseDate: '2026-09-22',
        description:
          "OpenAI's GPT-6 Luna - the small, fast GPT-6 model for high-volume and latency-sensitive work, with reasoning, vision, and tool use.",
      },

      // GPT 5.6 (Sol / Luna / Terra) - reasoning flagships. Tiered pricing: the higher
      // rate applies once the prompt exceeds 272k input tokens (long context).
      {
        id: ChatModels.GPT5_6_SOL,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5.6 Sol',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_050_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          // Regular list price. OpenAI runs a promotional $4 / $20 ($8 / $30 long context) through at
          // least 2026-11-21; it is deliberately not carried so the seed does not go stale when it ends.
          272_000: { input: 5.0 / 1_000_000, output: 30.0 / 1_000_000 }, // <=272k: $5.00 / 1M in, $30.00 / 1M out
          1_050_000: { input: 10.0 / 1_000_000, output: 45.0 / 1_000_000 }, // >272k: $10.00 / 1M in, $45.00 / 1M out
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 0,
        trainingCutoff: '2026-01-01',
        releaseDate: '2026-06-23',
        description:
          "OpenAI's GPT-5.6 Sol - flagship of the 5.6 family. Top-tier reasoning, coding, and vision with a 1M+ context window and native tool use for the most demanding professional work.",
      },
      {
        id: ChatModels.GPT5_6_TERRA,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5.6 Terra',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_050_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          272_000: { input: 2.0 / 1_000_000, output: 12.0 / 1_000_000 }, // <=272k: $2.00 / 1M in, $12.00 / 1M out
          1_050_000: { input: 4.0 / 1_000_000, output: 18.0 / 1_000_000 }, // >272k: $4.00 / 1M in, $18.00 / 1M out
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 1,
        trainingCutoff: '2026-01-01',
        releaseDate: '2026-06-23',
        description:
          'GPT-5.6 Terra - the balanced GPT-5.6 variant. Strong reasoning and vision, priced between Sol and Luna, a reliable workhorse for everyday professional tasks.',
      },
      {
        id: ChatModels.GPT5_6_LUNA,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5.6 Luna',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_050_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          272_000: { input: 0.2 / 1_000_000, output: 1.2 / 1_000_000 }, // <=272k: $0.20 / 1M in, $1.20 / 1M out
          1_050_000: { input: 0.4 / 1_000_000, output: 1.8 / 1_000_000 }, // >272k: $0.40 / 1M in, $1.80 / 1M out
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 2,
        trainingCutoff: '2026-01-01',
        releaseDate: '2026-06-23',
        description:
          'GPT-5.6 Luna - the fast, cost-efficient GPT-5.6 variant. Great for high-volume workloads that still need solid reasoning, vision, and tool use.',
      },

      // GPT 5.5
      {
        id: ChatModels.GPT5_5,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5.5',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_050_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: false,
        pricing: {
          272_000: { input: 5.0 / 1_000_000, output: 30.0 / 1_000_000 }, // <=272k: $5.00 / 1M in, $30.00 / 1M out
          1_050_000: { input: 10.0 / 1_000_000, output: 45.0 / 1_000_000 }, // >272k: $10.00 / 1M in, $45.00 / 1M out
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 0,
        trainingCutoff: '2025-12-01',
        releaseDate: '2026-04-27',
        description:
          "OpenAI's next-generation flagship GPT-5.5 model. A new class of intelligence for coding and professional work with a 1M+ context window, advanced reasoning, vision, and tool use.",
      },

      // GPT 5.4
      {
        id: ChatModels.GPT5_4,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5.4',
        backend: ModelBackend.OpenAI,
        contextWindow: 1_050_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          272_000: { input: 2.5 / 1_000_000, output: 15.0 / 1_000_000 }, // <=272k: $2.50 / 1M in, $15.00 / 1M out
          1_050_000: { input: 5.0 / 1_000_000, output: 22.5 / 1_000_000 }, // >272k: $5.00 / 1M in, $22.50 / 1M out
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 1,
        trainingCutoff: '2025-08-31',
        releaseDate: '2026-03-05',
        description:
          'High-performing GPT-5.4 model with strong reasoning, creativity, and vision understanding. A reliable workhorse in the GPT-5 family.',
      },
      {
        id: ChatModels.GPT5_4_MINI,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5.4 Mini',
        backend: ModelBackend.OpenAI,
        contextWindow: 400_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          400000: { input: 0.75 / 1_000_000, output: 4.5 / 1_000_000 }, // $0.75 / 1M Input tokens, $4.50 / 1M Output tokens
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 2,
        trainingCutoff: '2025-08-31',
        releaseDate: '2026-03-17',
        description:
          'Compact GPT-5.4 variant balancing strong performance with lower cost. Great for everyday tasks needing solid reasoning and vision.',
      },
      {
        id: ChatModels.GPT5_4_NANO,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5.4 Nano',
        backend: ModelBackend.OpenAI,
        contextWindow: 400_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: true,
        pricing: {
          400000: { input: 0.2 / 1_000_000, output: 1.25 / 1_000_000 }, // $0.20 / 1M Input tokens, $1.25 / 1M Output tokens
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 2,
        trainingCutoff: '2025-08-31',
        releaseDate: '2026-03-17',
        description:
          'Ultra-lightweight GPT-5.4 model optimized for speed and cost efficiency. Ideal for high-volume workloads and quick interactions.',
      },

      // GPT 5.2
      {
        id: ChatModels.GPT5_2,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5.2',
        backend: ModelBackend.OpenAI,
        contextWindow: 400_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: false,
        pricing: {
          400000: { input: 1.75 / 1_000_000, output: 14.0 / 1_000_000 }, // $1.75 / 1M Input tokens, $14.00 / 1M Output tokens
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 1,
        trainingCutoff: '2025-08-31',
        releaseDate: '2025-12-12',
        description:
          'Previous-generation GPT-5 flagship with robust multimodal understanding and deep analytical capabilities.',
        isSlowModel: true,
      },
      {
        id: ChatModels.GPT5_2_CHAT_LATEST,
        type: 'text' as const,
        name: 'GPT-5.2 Chat Latest',
        backend: ModelBackend.OpenAI,
        contextWindow: 128_000,
        max_tokens: 16_384,
        can_stream: true,
        can_think: false,
        pricing: {
          128_000: { input: 1.75 / 1_000_000, output: 14.0 / 1_000_000 }, // $1.75 / 1M Input tokens, $14.00 / 1M Output tokens
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 1,
        trainingCutoff: '2024-09-30',
        releaseDate: '2025-11-13',
        deprecationDate: '2026-08-10', // Deprecated as per https://platform.openai.com/docs/deprecations
        description: 'Latest GPT-5.2 model version. Automatically updated with improvements and optimizations.',
      },

      // GPT 5.1
      {
        id: ChatModels.GPT5_1,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5.1',
        backend: ModelBackend.OpenAI,
        contextWindow: 400_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: false,
        pricing: {
          400000: { input: 1.25 / 1_000_000, output: 10.0 / 1_000_000 }, // $1.25 / 1M Input tokens, $10.00 / 1M Output tokens
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 1,
        trainingCutoff: '2024-10-01',
        releaseDate: '2025-11-13',
        description:
          'Early GPT-5 series model with solid reasoning and vision support. Reliable for general-purpose tasks at competitive pricing.',
        isSlowModel: true,
      },

      // GPT-5 Family
      {
        id: ChatModels.GPT5,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5',
        backend: ModelBackend.OpenAI,
        contextWindow: 400_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: false,
        pricing: {
          400000: { input: 1.25 / 1_000_000, output: 10.0 / 1_000_000 }, // $1.25 / 1M Input tokens, $10.00 / 1M Output tokens
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 2,
        trainingCutoff: '2024-10-01',
        releaseDate: '2025-08-07',
        deprecationDate: '2026-12-11', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's advanced language model with exceptional reasoning, creativity, and multimodal capabilities. Ideal for complex tasks requiring deep understanding.",
        isSlowModel: true,
      },
      {
        id: ChatModels.GPT5_MINI,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5 Mini',
        backend: ModelBackend.OpenAI,
        contextWindow: 400_000,
        max_tokens: 128_000,
        can_stream: true,
        can_think: false,
        pricing: {
          400000: { input: 0.25 / 1_000_000, output: 2.0 / 1_000_000 }, // $0.25 / 1M Input tokens, $2.00 / 1M Output tokens
        },
        supportsVision: true,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 2,
        trainingCutoff: '2024-05-31',
        releaseDate: '2025-08-07',
        deprecationDate: '2026-12-11', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          'Efficient multimodal model with vision and tool support, suitable for cost-sensitive tasks requiring image analysis and extended context.',
      },
      {
        id: ChatModels.GPT5_NANO,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-5 Nano',
        backend: ModelBackend.OpenAI,
        contextWindow: 400_000,
        max_tokens: 64_000,
        can_stream: true,
        can_think: false,
        pricing: {
          400000: { input: 0.05 / 1_000_000, output: 0.4 / 1_000_000 }, // $0.05 / 1M Input tokens, $0.40 / 1M Output tokens
        },
        supportsVision: false,
        supportsImageVariation: false,
        supportsTools: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 3,
        trainingCutoff: '2024-05-31',
        releaseDate: '2025-08-07',
        deprecationDate: '2026-12-11', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          'Ultra-efficient GPT-5 variant designed for lightweight tasks and edge deployment. Exceptional value for routine operations.',
      },
      {
        id: ChatModels.GPT4o,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-4o',
        backend: ModelBackend.OpenAI,
        contextWindow: 128000,
        max_tokens: 4096,
        can_stream: true,
        pricing: {
          // $2.50 / 1M Input, $10 / 1M Output, $1.25 / 1M cached input (0.5x, not the 0.1x default)
          8000: { input: 2.5 / 1000000, output: 10 / 1000000, cache_read: 1.25 / 1000000 },
        },
        supportsVision: true,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 10,
        supportsTools: true,
        deprecationDate: '2027-01-14', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's multimodal model with strong vision capabilities and reasoning. Good for tasks requiring image understanding and complex tool use.",
      },
      {
        id: ChatModels.GPT4o_MINI,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-4o Mini',
        backend: ModelBackend.OpenAI,
        contextWindow: 128000,
        max_tokens: 16384,
        can_stream: true,
        pricing: {
          // $0.15 / 1M Input, $0.60 / 1M Output, $0.075 / 1M cached input (0.5x, not the 0.1x default)
          8000: { input: 0.15 / 1000000, output: 0.6 / 1000000, cache_read: 0.075 / 1000000 },
        },
        supportsVision: true,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 10,
        supportsTools: true,
        deprecationDate: '2027-01-14', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's cost-effective multimodal model with vision capabilities. Good for routine tasks requiring image understanding at lower cost.",
      },
      {
        id: ChatModels.GPT4_TURBO,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-4 Turbo',
        backend: ModelBackend.OpenAI,
        supportsImageVariation: false,
        contextWindow: 128000,
        max_tokens: 4096,
        can_stream: true,
        pricing: {
          128000: { input: 10 / 1000000, output: 30 / 1000000 }, // $10 / 1M Input tokens, $30 / 1M Output tokens
        },
        supportsVision: true,
        logoFile: 'OpenAI_Logo.svg',
        rank: 10,
        supportsTools: true,
        deprecationDate: '2026-10-23', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          'Delivers fast, efficient text generation with advanced reasoning, a large context window, and integrated vision and tool capabilities.',
      },
      {
        id: ChatModels.GPT4,
        isSuperseded: true,
        type: 'text' as const,
        name: 'GPT-4',
        backend: ModelBackend.OpenAI,
        contextWindow: 8192,
        // Half the context window, deliberately: this was listed as the full 8192, which left
        // maxSafeInputTokens (context - output - buffer) negative and silently emptied the prompt.
        // Whatever the provider's own output ceiling is, this entry has to keep that figure positive.
        max_tokens: 4096,
        can_stream: true,
        pricing: {
          8000: { input: 30 / 1000000, output: 60.0 / 1000000 }, // $30 / 1M Input tokens, $60 / 1M Output tokens
        },
        supportsVision: false,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 11,
        supportsTools: false,
        deprecationDate: '2026-10-23', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          "OpenAI's original GPT-4 model. Legacy model good for basic tasks and content generation, but newer models offer better capabilities.",
      },
      // OpenAI Image Models
      //
      // max_tokens equals contextWindow on purpose here: both are the prompt-length limit,
      // and max_tokens is never sent to the image API. Do not "correct" it to a smaller
      // output reserve - safeInputWindow (ChatCompletionProcess) skips the reserve for media
      // types precisely because there is no token output to reserve.
      {
        id: ImageModels.GPT_IMAGE_1,
        type: 'image',
        name: 'GPT-Image-1',
        backend: ModelBackend.OpenAI,
        contextWindow: 10000,
        supportsImageVariation: true,
        max_tokens: 10000,
        pricing: {
          1: { input: 8 / 1000000, output: 32 / 1000000 }, // $8 / 1M Input tokens, $32 / 1M Output tokens
        },
        description:
          'OpenAI GPT-Image-1 - Advanced multimodal image generation with text integration, supporting up to 2048x2048 resolution and image editing capabilities.',
        rank: 10,
        deprecationDate: '2026-10-23', // Deprecated as per https://platform.openai.com/docs/deprecations
        replacedBy: ImageModels.GPT_IMAGE_2,
      },
      {
        id: ImageModels.GPT_IMAGE_1_5,
        type: 'image',
        name: 'GPT-Image-1.5',
        backend: ModelBackend.OpenAI,
        contextWindow: 10000,
        supportsImageVariation: true,
        max_tokens: 10000,
        pricing: {
          1: { input: 8 / 1000000, output: 32 / 1000000 }, // $8 / 1M Input tokens, $32 / 1M Output tokens (same as GPT-Image-1)
        },
        description:
          'OpenAI GPT-Image-1.5 - Enhanced version of GPT-Image-1 with improved image generation quality and text integration, supporting up to 2048x2048 resolution and image editing capabilities.',
        rank: 9,
        deprecationDate: '2026-12-01', // Deprecated as per https://platform.openai.com/docs/deprecations
      },
      {
        id: ImageModels.GPT_IMAGE_2,
        type: 'image',
        name: 'GPT-Image-2',
        backend: ModelBackend.OpenAI,
        contextWindow: 10000,
        supportsImageVariation: true,
        max_tokens: 10000,
        pricing: {
          1: { input: 8 / 1000000, output: 30 / 1000000 },
        },
        deprecationDate: '2027-02-10', // Deprecated as per https://platform.openai.com/docs/deprecations
        description:
          'OpenAI GPT-Image-2 - State-of-the-art image generation with flexible resolutions up to 4K, improved quality, and fast generation. Supports editing and multi-image reference inputs.',
        rank: 8,
        releaseDate: '2026-04-21',
      },
      {
        id: ImageModels.GPT_IMAGE_2_5_SUNBURST,
        type: 'image',
        name: 'GPT-Image-2.5 Sunburst',
        backend: ModelBackend.OpenAI,
        contextWindow: 10000,
        supportsImageVariation: true,
        max_tokens: 10000,
        pricing: {
          1: { input: 8 / 1000000, output: 30 / 1000000 }, // Same token rates as GPT-Image-2
        },
        description:
          "OpenAI GPT-Image-2.5 Sunburst - OpenAI's most capable image generation and editing model, best where editing precision matters most.",
        rank: 6,
        releaseDate: '2026-09-08',
      },
      {
        id: ImageModels.GPT_IMAGE_2_5_FLARE,
        type: 'image',
        name: 'GPT-Image-2.5 Flare',
        backend: ModelBackend.OpenAI,
        contextWindow: 10000,
        supportsImageVariation: true,
        max_tokens: 10000,
        pricing: {
          1: { input: 8 / 1000000, output: 30 / 1000000 }, // Same token rates as GPT-Image-2
        },
        description: 'OpenAI GPT-Image-2.5 Flare - Fast, high-quality everyday image generation and editing.',
        rank: 7,
        releaseDate: '2026-09-08',
      },
      {
        id: ImageModels.GPT_IMAGE_1_MINI,
        type: 'image',
        name: 'GPT-Image-1 Mini',
        backend: ModelBackend.OpenAI,
        contextWindow: 10000,
        supportsImageVariation: true,
        max_tokens: 10000,
        pricing: {
          1: { input: 4 / 1000000, output: 16 / 1000000 }, // Lower pricing for mini variant
        },
        description:
          'OpenAI GPT-Image-1 Mini - Faster, cost-effective version of GPT-Image-1 with good quality image generation and text integration, supporting up to 2048x2048 resolution and image editing capabilities.',
        rank: 11,
        deprecationDate: '2026-12-01', // Deprecated as per https://platform.openai.com/docs/deprecations
      },
      // OpenAI Speech-to-Text Models
      {
        id: SpeechToTextModels.WHISPER_1,
        type: 'speech-to-text',
        // private: true,
        name: 'Whisper-1',
        backend: ModelBackend.OpenAI,
        contextWindow: 25_000_000, // ~25MB file limit
        max_tokens: 448,
        can_stream: false,
        pricing: {
          60: { input: 0.006 / 60, output: 0 }, // $0.006 per minute
        },
        supportsVision: false,
        supportsTools: false,
        supportsImageVariation: false,
        logoFile: 'OpenAI_Logo.svg',
        rank: 11,
        description:
          "OpenAI's speech-to-text model supporting multiple languages and audio formats. Optimized for transcription and translation tasks.",
      },
    ];
  }

  /**
   * Request a chat-based completion from the LLM.  The response is delivered
   * by calling the caller-provided `cb()`.  It may be called once if the reply
   * is delivered as a single response, or may come in chunks, if streaming, with
   * each chunk being the additional new text generated by the model.
   * Caller should await this function to ensure the completion is complete. Any
   * errors will be thrown.
   */
  // The OpenAI API uses max_completion_tokens for O1 and GPT-5 models instead of max_tokens.
  async complete(
    model: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>,
    callback: (text: (string | null | undefined)[], completionInfo: CompletionInfo) => Promise<void>,
    toolsUsed: Array<RecordableToolUse> = []
  ): Promise<void> {
    const retrySignal = getAbortAwareRetrySignal(options, this.supportsSingleAttempt);
    if (retrySignal && this.usesFederatedCredentials) {
      throw new Error('Abort-aware completion retries do not support federated credentials');
    }
    const { client, token } = await this.clientForNextRequest(options.abortSignal);
    const activeCapture = this.usageCapture.getStore();
    const inheritedCapture = (options._internal as NativeUsageInternal | undefined)?.[nativeUsageCaptureOwner];
    const capture =
      inheritedCapture && inheritedCapture === activeCapture
        ? inheritedCapture
        : new OpenAiNativeUsageCapture(this.nativeUsageContext);
    const capturedOptions = {
      ...options,
      _internal: { ...options._internal, [nativeUsageCaptureOwner]: capture } as NativeUsageInternal,
    };
    const observedCallback: typeof callback = (text, info) => {
      const observations = capture.snapshot();
      capture.published();
      return callback(text, observations ? { ...info, openAiUsageObservations: observations } : info);
    };
    const run = () =>
      this.requestClient.run(client, () =>
        this.usageCapture.run(capture, () =>
          this.completeWithResolvedCredential(model, messages, capturedOptions, observedCallback, toolsUsed)
        )
      );
    try {
      return await (token === undefined ? run() : callToken.run(token, run));
    } catch (err) {
      capture.failed();
      if (capture.unpublished()) {
        try {
          await observedCallback([], {});
        } catch {
          /* Preserve the original completion failure. */
        }
      }
      // The provider rejected an issued token (e.g. revoked early): never resend, but stop
      // serving that token from the cache.
      if (err instanceof OpenAI.AuthenticationError && this.federated?.client === client) {
        this.federated.token.invalidate();
      }
      throw err;
    }
  }

  private async completeWithResolvedCredential(
    model: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>,
    callback: (text: (string | null | undefined)[], completionInfo: CompletionInfo) => Promise<void>,
    toolsUsed: Array<RecordableToolUse> = []
  ): Promise<void> {
    const priorToolFailure = toolsUsed.some(t => t.success === false);
    const retrySignal = getAbortAwareRetrySignal(options, this.supportsSingleAttempt);
    this.currentModel = model;
    options = {
      temperature: 0.9,
      ...options,
    };

    // Tool chaining safeguard: Track and limit recursive tool calls
    const toolCallCount = options._internal?.toolCallCount ?? 0;
    const requestStartedAt = options._internal?.requestStartedAt ?? Date.now();
    if (options._internal?.requestStartedAt === undefined) {
      options = { ...options, _internal: { ...options._internal, requestStartedAt } };
    }

    // Multi-turn token accumulators. Each OpenAI API call (every recursive
    // tool round-trip) is billed independently, so we add each turn's usage
    // and emit the running total on every cb call. wrappedOnChunk in
    // cliCompletions assigns rather than adds, so emitting accum+thisTurn
    // keeps the running total correct across recursive turns. Non-emitting
    // tool-result transient cb calls intentionally keep tokens at 0.
    const accumInputTokens = options._internal?.accumInputTokens ?? 0;
    const accumOutputTokens = options._internal?.accumOutputTokens ?? 0;
    // Cache reads accumulate alongside the CACHE-INCLUSIVE accumInputTokens; the two
    // are only made disjoint at the emit, by splitCachedInput.
    const accumCacheReadTokens = options._internal?.accumCacheReadTokens ?? 0;
    const accumTurnUsage = options._internal?.accumTurnUsage;
    const accumReasoningTokens = options._internal?.accumReasoningTokens;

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
          // Reset a caller-forced tool_choice to 'auto' on recursion so it can't
          // persist past the first turn. (Tools are dropped here and tool_choice is
          // only applied when tools are present, so this is just an explicit invariant.)
          tool_choice: 'auto',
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

    // Reasoning models in the GPT-5 narrator family silently break tool calling on
    // /v1/chat/completions (they write the call as text instead of emitting a real
    // tool_call). Route those turns to the Responses API, where
    // reasoning + tools work together and `reasoning_effort` is preserved. Only when
    // function tools are actually present; the terminal (no-tools) synthesis turn
    // falls through to the streaming chat path below.
    if (options.tools?.length && this.usesResponsesToolTransport(model)) {
      return this.completeViaResponses(model, messages, options, callback, toolsUsed);
    }

    const profile = this._dispatch.profileFor(model);
    // Per FIELD, not per profile: a sparse row must not read as a negative
    // assertion. See usesResponsesToolTransport.
    const isO1Model = profile?.messageFormat !== undefined ? profile.messageFormat === 'o1' : O1_MODELS.includes(model);
    const usesMaxCompletionTokens =
      profile?.maxTokensParam !== undefined
        ? profile.maxTokensParam === 'max_completion_tokens'
        : O1_MODELS.includes(model) ||
          GPT5_MODELS.includes(model) ||
          GPT5_1_MODELS.includes(model) ||
          GPT5_2_MODELS.includes(model) ||
          GPT5_4_MODELS.includes(model) ||
          GPT5_5_MODELS.includes(model) ||
          GPT5_6_MODELS.includes(model) ||
          GPT6_MODELS.includes(model);
    // GPT-5.1/5.2/5.4 share the same complexity->reasoning-effort mapping (effortMap_GPT5_1_2).
    const usesGPT5EffortMap = this.usesGPT5EffortMap(model);

    // Base parameters that work for all models
    const parameters: ChatCompletionCreateParams & ReasoningParameter = {
      model,
      messages: this.formatMessages(messages, isO1Model, model, options),
      temperature: options.temperature ?? 0.9,
      // Explicit even though Chat Completions defaults to false, so a default change cannot start retaining requests.
      store: false,
      // Attribute the request to the end user (opaque, non-PII) so OpenAI can
      // scope abuse enforcement to them instead of the shared platform key.
      ...(this._endUserId ? { safety_identifier: this._endUserId } : {}),
    };

    // Add parameters conditionally based on model type
    const supportsReasoning = supportsOpenAIReasoningEffort(this._dispatch.for(model), model);
    // A reasoning model that is only known through the catalog is not in
    // FIXED_TEMPERATURE_MODELS, and OpenAI rejects any temperature but 1 on one.
    // Losing temperature control on a model that would have accepted it is
    // recoverable; a 400 on every turn is not. Keyed on the profile STATING the
    // reasoning-shaped max-tokens param rather than on a row merely existing, so
    // a sparse patch cannot pin a seeded model's temperature as a side effect.
    const requiresFixedTemp =
      FIXED_TEMPERATURE_MODELS.has(model) ||
      (profile?.maxTokensParam === 'max_completion_tokens' && this._dispatch.for(model)?.can_think === true);
    if (usesMaxCompletionTokens) {
      // Force temperature to 1.0 for models in FIXED_TEMPERATURE_MODELS
      // (reasoning models, chat-latest variants, and GPT-5.5).
      // Otherwise temperature stays user-configurable.
      Object.assign(parameters, {
        ...(requiresFixedTemp && { temperature: 1.0 }),
        stream: true,
        stream_options: { include_usage: true },
        ...(options.maxTokens && { max_completion_tokens: floorOutputBudget(options.maxTokens) }),
      });

      // Only add reasoning_effort for models that support it (o1-preview/o1-mini do not).
      // Also skip when function tools are present for models where OpenAI rejects the
      // combination on /v1/chat/completions (currently GPT-5.4 family). Until we wire up
      // /v1/responses, dropping reasoning_effort keeps tool calling functional.
      const toolsPresent = !!options.tools?.length;
      const reasoningEffortIncompatibleWithTools =
        toolsPresent && openAIEffortIncompatibleWithTools(this._dispatch.for(model), model);

      if (supportsReasoning && !reasoningEffortIncompatibleWithTools) {
        // Determine reasoning effort: explicit setting takes precedence over auto-classification
        let reasoningEffort: ReasoningEffort | undefined;

        if (options.reasoningEffort) {
          // User explicitly set reasoning effort - use it directly
          reasoningEffort = options.reasoningEffort;
          this.logger.debug(`Using explicit reasoning effort: ${reasoningEffort}`);
        } else if (options.complexity && effortMap[options.complexity]) {
          // Auto-classify based on query complexity
          reasoningEffort = usesGPT5EffortMap ? effortMap_GPT5_1_2[options.complexity] : effortMap[options.complexity];
          this.logger.debug(
            `Auto-classified reasoning effort from complexity '${options.complexity}': ${reasoningEffort}`
          );
        }

        if (reasoningEffort) {
          Object.assign(parameters, {
            reasoning_effort: reasoningEffort,
          });
        }
      } else if (supportsReasoning && reasoningEffortIncompatibleWithTools) {
        // `supportsReasoning` is re-checked here so the log only fires for models
        // where `reasoning_effort` would otherwise have been set. The id sets keep
        // incompatible a subset of supported, but a catalog row can state
        // effortIncompatibleWithTools on a model it never marked reasoning, so the
        // explicit conjunction is load-bearing.
        this.logger.debug(
          `Skipping reasoning_effort for ${model}: function tools present, ` +
            `OpenAI rejects this combination on /v1/chat/completions (requires /v1/responses).`
        );
      }
    } else {
      // OpenAI API doesn't support streaming with n > 1
      const useStreaming = options.stream && (!options.n || options.n === 1);

      // Non-O1 models support these parameters
      Object.assign(parameters, {
        top_p: options.topP,
        // n is only used for non-streaming completions; default 1.
        n: options.n || 1,
        stop: options.stop,
        logit_bias: options.logitBias,
        presence_penalty: options.presencePenalty,
        frequency_penalty: options.frequencyPenalty,
        stream: useStreaming,
        max_tokens: floorOutputBudget(options.maxTokens),
        ...(useStreaming && { stream_options: { include_usage: true } }),
      });
    }

    if (options.tools?.length) {
      parameters.tools = this.formatTools(options.tools);

      // Apply tool_choice if specified (forces model to use specific tool)
      if (options.tool_choice) {
        parameters.tool_choice = options.tool_choice;
      }

      // Apply parallel_tool_calls if specified (should be false for structured outputs)
      if (options.parallel_tool_calls !== undefined) {
        parameters.parallel_tool_calls = options.parallel_tool_calls;
      }
    }

    // Structured output via OpenAI's native response_format.
    // OpenAI's strict-mode subset rejects schemas that contain `oneOf` at the
    // top level, mix `additionalProperties` settings, or use unsupported
    // primitive types. We pass the schema through as-is and surface OpenAI's
    // 400 to the caller so the contract violation is reported at the source.
    if (options.responseFormat?.type === 'json_schema') {
      const rf = options.responseFormat;
      // Cast to any: OpenAI's typed `response_format` lives on a newer
      // ChatCompletionCreateParams but TS sees the older shape here.
      (parameters as any).response_format = {
        type: 'json_schema',
        json_schema: {
          name: rf.json_schema.name,
          ...(rf.json_schema.description ? { description: rf.json_schema.description } : {}),
          schema: rf.json_schema.schema,
          ...(rf.json_schema.strict !== undefined ? { strict: rf.json_schema.strict } : { strict: true }),
        },
      };
    } else if (options.responseFormat?.type === 'text') {
      (parameters as any).response_format = { type: 'text' };
    }

    if (options.retryMode === 'single-attempt') {
      parameters.stream = false;
      delete parameters.stream_options;
    }

    const roundStart = Date.now();
    let firstChunkAt: number | null = null;
    const evaluation = options._internal?.evaluation;
    if (evaluation) {
      const info = this._dispatch.for(model);
      if (!info) throw new BadRequestError('Evaluation model metadata missing.');
      parameters.stream = false;
      delete parameters.stream_options;
      assertEvaluationTextWire(parameters);
      assertEvaluationWireBound(parameters, info.contextWindow);
      await evaluation.admit(info, parameters.model, parameters.max_completion_tokens ?? parameters.max_tokens ?? 0);
    }
    const thinkingMeter = options._internal?.thinkingMeter;
    // Boolean() keeps the compiler from narrowing `parameters` to nothing inside the check.
    const streaming = Boolean(parameters.stream);
    const createCompletion = (requestOptions: OpenAI.RequestOptions) => {
      const client =
        thinkingMeter && streaming && thinksBeforeAnswering(parameters.reasoning_effort)
          ? this.api.withOptions({
              fetch: meteredFetch(thinkingMeter, {
                maxOutputTokens: parameters.max_completion_tokens ?? undefined,
                pace: CHAT_THINKING_PACE,
              }),
            })
          : this.api;
      return client.chat.completions.create(parameters as ChatCompletionCreateParams, requestOptions);
    };
    // Wrap with retry for transient network errors (TLS abort, fetch terminated)
    const response = retrySignal
      ? await retryAbortAware(() => createCompletion({ signal: retrySignal, maxRetries: 0 }), retrySignal, {
          ...(options.retryMode === 'single-attempt' ? { maxAttempts: 1 } : {}),
          onRetry: ({ error, delayMs }) => {
            this.logger.warn('Retrying OpenAI completion', { model, delayMs });
            options._internal?.turnTelemetry?.onRetry({ error, delayMs, model });
          },
        })
      : await withRetry(
          () => createCompletion({ signal: options.abortSignal, ...(evaluation ? { maxRetries: 0 } : {}) }),
          {
            maxRetries: evaluation ? 0 : 3,
            initialDelayMs: 500,
            maxDelayMs: 10000,
            jitterFactor: 0.25,
            isRetryable: err => isRetryableError(err) && !isUserInitiatedAbort(err, options.abortSignal),
            logger: this.logger,
            abortSignal: options.abortSignal,
            onRetry: ({ error, delayMs }) => options._internal?.turnTelemetry?.onRetry({ error, delayMs, model }),
          }
        ).then(r => r.result);
    if (options.retryMode === 'single-attempt' && !(response instanceof Stream)) {
      if (!matchesOpenAIResponseModel(parameters.model, response.model))
        throw new Error('Provider response model identity is unverified');
      const cached = response.usage?.prompt_tokens_details?.cached_tokens;
      assertMeasuredProviderUsage({
        inputTokens: response.usage?.prompt_tokens,
        outputTokens: response.usage?.completion_tokens,
        ...(cached !== undefined ? { cacheReadInputTokens: cached } : {}),
      });
      if ((cached ?? 0) > (response.usage?.prompt_tokens ?? 0))
        throw new Error('Provider response contained invalid measured cache usage');
      if (!retrySignal?.aborted && response.usage) {
        const measured = splitCacheInclusiveInput(response.usage.prompt_tokens, cached ?? 0);
        await callback([], {
          ...measured,
          outputTokens: response.usage.completion_tokens,
          turnUsage: appendCacheInclusiveTurn(
            undefined,
            response.usage.prompt_tokens,
            cached ?? 0,
            response.usage.completion_tokens
          ),
        });
      }
    }

    if (retrySignal && response instanceof Stream) {
      // Reasoning models can use an internal stream even with stream:false.
      await consumeAbortAwareChatStream(response, retrySignal, callback);
      return;
    }

    // Non-streaming: the full response is back here. Streaming: reassigned once the stream is drained.
    let modelDoneAt = Date.now();
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens: number | undefined;

    if (!(response instanceof Stream)) {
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
      if (evaluation) {
        const answered = response;
        await reconcileAfterDispatch(
          evaluation,
          () => {
            const usage = answered.usage;
            if (!usage || answered.model !== model) throw new Error('Evaluation provider identity or usage missing');
            const cachedTokens = usage.prompt_tokens_details?.cached_tokens;
            const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens;
            if (cachedTokens === undefined || reasoningTokens === undefined)
              throw new Error('Evaluation cache or reasoning usage missing');
            return {
              inputTokens: usage.prompt_tokens,
              outputTokens: usage.completion_tokens,
              cacheReadTokens: cachedTokens,
              reasoningTokens,
            };
          },
          this.logger
        );
      }
      const streamedText: string[] = [];
      const turnCacheReadTokens = cachedTokensFromUsage(
        response.usage as unknown as Record<string, unknown> | undefined
      );
      const totalCacheReadTokens = accumCacheReadTokens + turnCacheReadTokens;
      const totalReasoningTokens = addReasoningTokens(accumReasoningTokens, reasoningTokensFromUsage(response.usage));

      if (!response.choices || response.choices.length === 0) {
        throw new Error('No choices returned from OpenAI API');
      }

      for (const c of response.choices) {
        if (!c.message) continue;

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
              isMcpTool: boolean;
            };
            const resolvedTools: ResolvedTool[] = [];
            for (const toolCall of c.message.tool_calls) {
              if (toolCall.type !== 'function' || !toolCall.function.arguments) continue;
              const toolDef = options.tools?.find(t => t.toolSchema.name === toolCall.function.name);
              const toolFn = toolDef?.toolFn;
              if (!toolFn) continue;
              try {
                const parsedParams = JSON.parse(toolCall.function.arguments);
                resolvedTools.push({
                  id: toolCall.id,
                  name: toolCall.function.name,
                  parameters: toolCall.function.arguments,
                  parsedParams,
                  toolFn,
                  isMcpTool: toolDef?._isMcpTool ?? false,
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

            type ToolPayload = {
              id: string;
              name: string;
              parameters: string;
              isMcpTool: boolean;
              result: { toString(): string };
            };

            this.logger.debug('[Tool Execution] Executing tools (OpenAI non-streaming)', {
              mode: parallelEnabled && resolvedTools.length > 1 ? 'parallel' : 'sequential',
              toolNames: resolvedTools.map(t => t.name),
            });

            const batchOutcomes = await executeToolsBatch<ToolPayload>(
              resolvedTools.map(({ id, name, parameters, parsedParams, toolFn, isMcpTool }) => async () => {
                this.logger.debug('Using tool:', name);
                const result = await toolFn(parsedParams);
                return { id, name, parameters, isMcpTool, result };
              }),
              { parallel: parallelEnabled, maxConcurrency: options.maxParallelTools }
            );

            type ToolOutcome =
              | {
                  ok: true;
                  id: string;
                  name: string;
                  parameters: string;
                  isMcpTool: boolean;
                  result: { toString(): string };
                }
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

            // The single shared guard for this whole recursive chain - reused unchanged if an
            // earlier level already created one, so a CHAINED MCP tool call's artifact and any
            // text buffered ahead of it stay in one true generation order. See anthropicBackend
            // and createRecursiveArtifactGuard for the same pattern.
            const inheritedArtifactGuard = options._internal?.artifactGuard;
            let artifactGuard = inheritedArtifactGuard;

            // Inject results in original order.
            // Keep tools if any resolved tool was an MCP tool - regardless of execution outcome.
            // Using resolvedTools (not outcomes) because a failing MCP tool should still enable
            // chaining: the model needs tools available to retry or continue the chain.
            const anyMcpTool = resolvedTools.some(t => t.isMcpTool);

            for (const outcome of outcomes) {
              if (!outcome.ok) {
                if (outcome.error instanceof PermissionDeniedError) throw outcome.error;
                // The tool layer leaves the failure log to the adapter: warn for expected refusals, error otherwise.
                this.logger[toolFailureLogLevel(outcome.error)]('[Tool Execution] Tool failed', {
                  toolName: outcome.name,
                  error: outcome.error instanceof Error ? outcome.error.message : 'Unknown error',
                });
                const errorMsg = stripToolArtifactMarkup(
                  `Error processing ${outcome.name} tool: ${
                    outcome.error instanceof Error ? outcome.error.message : 'Unknown error'
                  }`,
                  ARTIFACT_REMOVED_PLACEHOLDER
                );
                streamedText[c.index] = errorMsg;
                recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, errorMsg, false);
                // Push error result so the model can acknowledge the failure
                this.pushToolMessages(
                  messages,
                  { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
                  errorMsg
                );
                continue;
              }

              const resultStr = outcome.result.toString();
              this.logger.debug('[Tool Result] Tool executed', { name: outcome.name, resultLength: resultStr.length });

              // Track per-outcome whether this specific tool streamed an artifact, which picks
              // the placeholder the model sees (delivered vs removed) - every result is still
              // sanitized below, not only the ones that streamed.
              let thisToolHadArtifact = false;

              // Stream artifact-generating tool results immediately to the client.
              await handleToolResultStreaming(
                outcome.name,
                outcome.result,
                async (results, artifactInfo) => {
                  thisToolHadArtifact = true;
                  if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
                  await artifactGuard.emitArtifact(results, {
                    inputTokens: 0,
                    outputTokens: 0,
                    toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
                    ...artifactInfo,
                  });
                },
                declaredArtifactType(options.tools, outcome.name)
              );

              // GPT tends to echo raw <artifact> markup verbatim, and the reply parser would render
              // the echo: strip it from every tool result, not only the ones that streamed.
              const sanitizedResult = stripToolArtifactMarkup(
                resultStr,
                thisToolHadArtifact ? ARTIFACT_DELIVERED_PLACEHOLDER : ARTIFACT_REMOVED_PLACEHOLDER
              );

              // Record the sanitized string, not resultStr - that's what the model actually saw.
              recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, sanitizedResult, true);

              this.pushToolMessages(
                messages,
                { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
                sanitizedResult
              );
            }

            const requestedToolNames = c.message.tool_calls.flatMap(call =>
              call.type === 'function' ? [call.function.name] : []
            );
            logToolRound(this.logger, {
              model,
              round: toolCallCount,
              msToFirstChunk: null,
              modelMs: modelDoneAt - roundStart,
              roundMs: Date.now() - roundStart,
              sinceRequestMs: Date.now() - requestStartedAt,
              stopReason: c.finish_reason ?? null,
              tools: summarizeToolOutcomes(outcomes),
            });

            if (shouldEndTurnAfterTools(requestedToolNames, options.tools, c.message.content)) {
              this.logger.info('[Tool Execution] Ending turn: answer already in hand, only end-of-turn tools ran', {
                model,
                toolsExecuted: requestedToolNames,
              });
              // Non-streaming never forwarded this round's text, so it rides on the terminal emit.
              await (artifactGuard?.callback ?? callback)([c.message.content ?? ''], {
                ...splitCacheInclusiveInput(
                  accumInputTokens + (response.usage?.prompt_tokens || 0),
                  totalCacheReadTokens
                ),
                outputTokens: accumOutputTokens + (response.usage?.completion_tokens || 0),
                ...reasoningTokensField(totalReasoningTokens),
                turnUsage: appendCacheInclusiveTurn(
                  accumTurnUsage,
                  response.usage?.prompt_tokens || 0,
                  turnCacheReadTokens,
                  response.usage?.completion_tokens || 0
                ),
                toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
                stopReason: 'tool_use',
              });
              if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
              return;
            }

            const keepTools = keepToolsForNextRound(anyMcpTool, priorToolFailure, toolsUsed);
            // Carry this turn's tokens forward so the terminal recursive call's
            // emits carry the full multi-turn billable total (each OpenAI API
            // call is billed independently - accumulating is required for
            // correct credit attribution).
            await this.complete(
              model,
              keepTools ? messages : stripToolDependentMessages(messages),
              {
                ...options,
                tools: keepTools ? options.tools : undefined,
                // First-turn-only tool_choice: after tools run, let the model synthesize.
                tool_choice: 'auto',
                _internal: {
                  ...options._internal,
                  toolCallCount: toolCallCount + 1,
                  accumInputTokens: accumInputTokens + (response.usage?.prompt_tokens || 0),
                  accumOutputTokens: accumOutputTokens + (response.usage?.completion_tokens || 0),
                  accumCacheReadTokens: totalCacheReadTokens,
                  accumTurnUsage: appendCacheInclusiveTurn(
                    accumTurnUsage,
                    response.usage?.prompt_tokens || 0,
                    turnCacheReadTokens,
                    response.usage?.completion_tokens || 0
                  ),
                  accumReasoningTokens: totalReasoningTokens,
                  artifactGuard,
                },
              },
              artifactGuard?.callback ?? callback,
              toolsUsed
            );

            // See anthropicBackend for why only a guard this level created is flushed.
            if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();

            return;
          } else {
            // Pass tool calls through callback without executing.
            // Terminal leaf - emit accumulated total plus this turn's tokens.
            this.logger.debug(`[Tool Execution] executeTools=false, passing tool calls to callback`);
            await callback([null], {
              ...splitCacheInclusiveInput(
                accumInputTokens + (response.usage?.prompt_tokens || 0),
                totalCacheReadTokens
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
            });
            return;
          }
        } else {
          streamedText[c.index] = c.message.content || '';
        }
      }

      // Extract cache stats if caching is enabled (OpenAI caching is automatic)
      const cacheStrategy = options.cacheStrategy;
      let cacheStats: CacheUsageStats | undefined;

      if (cacheStrategy?.enableCaching && response.usage) {
        const adapter = getCachingAdapter(ModelBackend.OpenAI);
        cacheStats = adapter.extractCacheStats(response as unknown as Record<string, unknown>, model);

        if (cacheStats) {
          logCacheStats(this.logger, cacheStats, { streaming: false });
        }
      }

      // Terminal turn - no choice had tool_calls (otherwise we'd have returned
      // above). Emit accumulated total plus this turn's tokens.
      const finishReason = normalizeOpenAIFinishReason(response.choices[0]?.finish_reason);
      logToolRound(this.logger, {
        model,
        round: toolCallCount,
        msToFirstChunk: null,
        modelMs: modelDoneAt - roundStart,
        roundMs: Date.now() - roundStart,
        sinceRequestMs: Date.now() - requestStartedAt,
        stopReason: response.choices[0]?.finish_reason ?? null,
        tools: [],
      });
      const completionInfo = {
        ...splitCacheInclusiveInput(accumInputTokens + (response.usage?.prompt_tokens || 0), totalCacheReadTokens),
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
        ...(options.responseFormat?.type === 'json_schema' ? { responseFormatMode: 'native' as const } : {}),
        ...(finishReason ? { stopReason: finishReason } : {}),
      };
      await callback(streamedText, completionInfo);
      retrySignal?.throwIfAborted();
      return;
    }

    const func: { name?: string; id?: string; parameters?: string }[] = [];
    let cachedTokensFromStream = 0;
    let chunkCount = 0;
    let usageChunkCount = 0;
    // Keep the last non-null finish_reason (mirrors anthropicBackend's stopReason
    // capture) - the terminal chunk of a round carries it, earlier chunks don't.
    let streamFinishReason: string | undefined;
    // This round's visible answer text, for shouldEndTurnAfterTools.
    let streamedRoundText = '';
    for await (const chunk of response) {
      firstChunkAt ??= Date.now();
      chunkCount++;
      options._internal?.turnTelemetry?.onStreamEvent?.(
        chunk.choices?.some(choice => choice.delta?.tool_calls?.length) ? 'tool_call' : 'event'
      );
      if (chunk.choices?.some(choice => choice.delta?.content || choice.delta?.tool_calls?.length)) {
        thinkingMeter?.answerStarted();
      }
      const streamedText: string[] = [];
      if (chunk.usage) {
        thinkingMeter?.callFinished();
        usageChunkCount++;
        this.logger.debug('[OpenAI] Chunk has usage data', {
          chunkNumber: chunkCount,
          promptTokens: chunk.usage.prompt_tokens,
          completionTokens: chunk.usage.completion_tokens,
          promptTokenDetails: chunk.usage.prompt_tokens_details,
        });

        inputTokens = Math.max(inputTokens, chunk.usage?.prompt_tokens || 0);
        outputTokens += chunk.usage?.completion_tokens || 0;
        reasoningTokens = addReasoningTokens(reasoningTokens, reasoningTokensFromUsage(chunk.usage));
        // Capture cached tokens if available in streaming response. Forwarded to
        // CompletionInfo via splitCachedInput, which SUBTRACTS them from inputTokens -
        // OpenAI's prompt_tokens INCLUDE cached tokens (unlike Anthropic, where the
        // fields are disjoint), so forwarding without subtracting would double-bill the
        // cached portion in provider-basis settlement.
        if (chunk.usage.prompt_tokens_details?.cached_tokens !== undefined) {
          // Max, not assign, for the same reason inputTokens is maxed above: a later
          // usage chunk reporting 0 must not erase a cache hit an earlier one reported,
          // which would silently restore full-rate billing on a warm turn.
          cachedTokensFromStream = Math.max(cachedTokensFromStream, chunk.usage.prompt_tokens_details.cached_tokens);
          if (cachedTokensFromStream > 0) {
            this.logger.debug('[OpenAI] Captured cached tokens', {
              cachedTokens: cachedTokensFromStream,
            });
          } else {
            this.logger.debug('[OpenAI] No cached tokens in chunk', {
              note: 'possible cache miss or first request',
            });
          }
        }
      }

      const startedTools: ToolStarted[] = [];
      chunk?.choices.forEach((c: ChatCompletionChunk.Choice) => {
        if (!isO1Model) {
          c.delta.tool_calls?.forEach((tool: ChatCompletionChunk.Choice.Delta.ToolCall) => {
            func[tool.index] ||= { parameters: '' };
            if (!func[tool.index].name && tool.function?.name) {
              startedTools.push({ name: tool.function.name, id: tool.id ?? func[tool.index].id });
            }
            func[tool.index].name ||= tool.function?.name;
            func[tool.index].id ||= tool.id;
            func[tool.index].parameters += tool.function?.arguments || '';
          });
        }

        if (c.delta.content) {
          streamedText[c.index] = (streamedText[c.index] || '') + c.delta.content;
          streamedRoundText += c.delta.content;
        }

        if (c.finish_reason) {
          streamFinishReason = c.finish_reason;
        }
      });

      for (const toolStarted of startedTools) {
        await callback([], { toolStarted });
      }

      // Always call the callback to maintain streaming, even during tool processing.
      // Emit accumulated total + this turn's running tokens so wrappedOnChunk
      // (assign-not-add) ends each turn at the cumulative cross-turn total.
      const normalizedFinishReason = normalizeOpenAIFinishReason(streamFinishReason);
      await callback(streamedText, {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, reasoningTokens)),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        ...(normalizedFinishReason ? { stopReason: normalizedFinishReason } : {}),
      });
    }
    // A stream that ended by itself without sending usage: tool time must not be counted as its thinking.
    if (!options.abortSignal?.aborted) thinkingMeter?.callFinished();
    modelDoneAt = Date.now();

    this.logger.debug('[OpenAI] Streaming completed', {
      totalChunks: chunkCount,
      chunksWithUsage: usageChunkCount,
      finalInputTokens: inputTokens,
      finalOutputTokens: outputTokens,
      finalCachedTokens: cachedTokensFromStream,
    });

    if (usageChunkCount === 0) {
      this.logger.debug('[OpenAI] No usage data received', {
        model,
        note: 'Expected for preview models - caching still works server-side but stats unavailable',
      });
    }

    // Extract cache stats after streaming completes (OpenAI caching is automatic)
    const cacheStrategy = options.cacheStrategy;
    let cacheStats: CacheUsageStats | undefined;

    if (cacheStrategy?.enableCaching && inputTokens > 0) {
      const adapter = getCachingAdapter(ModelBackend.OpenAI);
      // Create a response object with usage info for cache stats extraction
      const mockResponse = {
        usage: {
          prompt_tokens: inputTokens,
          completion_tokens: outputTokens,
          prompt_tokens_details: {
            // Use the cached tokens we captured from the streaming chunks
            cached_tokens: cachedTokensFromStream,
          },
        },
      };
      cacheStats = adapter.extractCacheStats(mockResponse, model);

      if (cacheStats) {
        logCacheStats(this.logger, cacheStats, { streaming: true });
      }
    }

    if (isO1Model || func.length === 0) {
      logToolRound(this.logger, {
        model,
        round: toolCallCount,
        msToFirstChunk: firstChunkAt === null ? null : firstChunkAt - roundStart,
        modelMs: modelDoneAt - roundStart,
        roundMs: Date.now() - roundStart,
        sinceRequestMs: Date.now() - requestStartedAt,
        stopReason: streamFinishReason ?? null,
        tools: [],
      });
    }

    // When response_format=json_schema is set on the streaming path with no
    // tool calls, the per-chunk callback above already delivered the structured
    // text. Emit a final empty cb to surface `responseFormatMode: 'native'` so
    // the SSE consumer sees it on the last frame.
    if ((isO1Model || func.length === 0) && options.responseFormat?.type === 'json_schema') {
      await callback([], {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, reasoningTokens)),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        cacheStats,
        responseFormatMode: 'native',
      });
    }

    if (!isO1Model && func.length > 0) {
      // Track all tool usage first
      for (const tool of func) {
        if (tool.name && tool.parameters) {
          toolsUsed.push({
            name: tool.name,
            arguments: tool.parameters,
            id: tool.id,
          });
        }
      }

      // Check if we should execute tools or just report them
      if (options.executeTools !== false) {
        // Resolve executable tools from the accumulated func list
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
          const { id, name } = tool;
          if (!id || !name) continue;
          const parameters = tool.parameters || '{}';
          const toolDef = options.tools?.find(t => t.toolSchema.name === name);
          const toolFn = toolDef?.toolFn;
          if (!toolFn) continue;
          try {
            const parsedParams = JSON.parse(parameters);
            resolvedTools.push({ id, name, parameters, parsedParams, toolFn, isMcpTool: toolDef?._isMcpTool ?? false });
          } catch {
            this.logger.warn('JSON parse error for tool parameters (skipping):', {
              name,
              parameterLength: parameters.length,
            });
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

        type ToolPayloadStream = {
          id: string;
          name: string;
          parameters: string;
          isMcpTool: boolean;
          result: { toString(): string };
        };

        this.logger.debug('[Tool Execution] Executing tools (OpenAI streaming)', {
          mode: parallelEnabled && resolvedTools.length > 1 ? 'parallel' : 'sequential',
          toolNames: resolvedTools.map(t => t.name),
        });

        const batchOutcomesStream = await executeToolsBatch<ToolPayloadStream>(
          resolvedTools.map(({ id, name, parameters, parsedParams, toolFn, isMcpTool }) => async () => {
            this.logger.debug('Using tool:', name);
            const result = await toolFn(parsedParams);
            return { id, name, parameters, isMcpTool, result };
          }),
          { parallel: parallelEnabled, maxConcurrency: options.maxParallelTools }
        );

        type ToolOutcome =
          | {
              ok: true;
              id: string;
              name: string;
              parameters: string;
              isMcpTool: boolean;
              result: { toString(): string };
            }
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

        // See the non-streaming branch above for why the shared artifactGuard exists.
        const inheritedArtifactGuard = options._internal?.artifactGuard;
        let artifactGuard = inheritedArtifactGuard;

        // Keep tools if any resolved tool was an MCP tool - regardless of execution outcome.
        // Using resolvedTools (not outcomes) because a failing MCP tool should still enable
        // chaining: the model needs tools available to retry or continue the chain.
        const anyMcpTool = resolvedTools.some(t => t.isMcpTool);

        const roundMessagesStart = messages.length;
        for (const outcome of outcomes) {
          if (!outcome.ok) {
            if (outcome.error instanceof PermissionDeniedError) throw outcome.error;
            // The tool layer leaves the failure log to the adapter: warn for expected refusals, error otherwise.
            this.logger[toolFailureLogLevel(outcome.error)]('[Tool Execution] Tool failed', {
              toolName: outcome.name,
              error: outcome.error instanceof Error ? outcome.error.message : 'Unknown error',
            });
            const errorMsg = stripToolArtifactMarkup(
              `Error processing ${outcome.name} tool: ${outcome.error instanceof Error ? outcome.error.message : 'Unknown error'}`,
              ARTIFACT_REMOVED_PLACEHOLDER
            );
            recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, errorMsg, false);
            // Push error result so the model can acknowledge the failure
            this.pushToolMessages(
              messages,
              { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
              errorMsg
            );
            continue;
          }

          const resultStr = outcome.result.toString();
          this.logger.debug('[Tool Result] Tool executed', { name: outcome.name, resultLength: resultStr.length });

          // Track per-outcome whether this specific tool streamed an artifact, which picks the
          // placeholder the model sees (delivered vs removed) - every result is still sanitized
          // below, not only the ones that streamed.
          let thisToolHadArtifact = false;

          // Stream artifact-generating tool results immediately to the client.
          // Emit accum + this turn's tokens - same shape as the per-chunk emit
          // above so wrappedOnChunk's cumulative running total isn't reset by
          // a smaller this-turn-only value.
          await handleToolResultStreaming(
            outcome.name,
            outcome.result,
            async (results, artifactInfo) => {
              thisToolHadArtifact = true;
              if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
              await artifactGuard.emitArtifact(results, {
                ...splitCacheInclusiveInput(
                  accumInputTokens + inputTokens,
                  accumCacheReadTokens + cachedTokensFromStream
                ),
                outputTokens: accumOutputTokens + outputTokens,
                turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
                ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, reasoningTokens)),
                toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
                cacheStats,
                ...artifactInfo,
              });
            },
            declaredArtifactType(options.tools, outcome.name)
          );

          // Same echo guard as the non-streaming branch above.
          const sanitizedResult = stripToolArtifactMarkup(
            resultStr,
            thisToolHadArtifact ? ARTIFACT_DELIVERED_PLACEHOLDER : ARTIFACT_REMOVED_PLACEHOLDER
          );

          recordToolResult(toolsUsed, { id: outcome.id, name: outcome.name }, sanitizedResult, true);

          this.pushToolMessages(
            messages,
            { id: outcome.id, name: outcome.name, parameters: outcome.parameters },
            sanitizedResult
          );
        }

        attachPreToolText(messages, roundMessagesStart, streamedRoundText);

        const requestedToolNames = func.flatMap(tool => (tool.name ? [tool.name] : []));
        logToolRound(this.logger, {
          model,
          round: toolCallCount,
          msToFirstChunk: firstChunkAt === null ? null : firstChunkAt - roundStart,
          modelMs: modelDoneAt - roundStart,
          roundMs: Date.now() - roundStart,
          sinceRequestMs: Date.now() - requestStartedAt,
          stopReason: streamFinishReason ?? null,
          tools: summarizeToolOutcomes(outcomes),
        });

        if (shouldEndTurnAfterTools(requestedToolNames, options.tools, streamedRoundText)) {
          this.logger.info('[Tool Execution] Ending turn: answer already streamed, only end-of-turn tools ran', {
            model,
            toolsExecuted: requestedToolNames,
          });
          await (artifactGuard?.callback ?? callback)([], {
            ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
            outputTokens: accumOutputTokens + outputTokens,
            ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, reasoningTokens)),
            turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
            toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
            cacheStats,
            stopReason: 'tool_use',
          });
          if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
          return;
        }

        const keepTools = keepToolsForNextRound(anyMcpTool, priorToolFailure, toolsUsed);
        // Carry this turn's tokens forward so the recursive call's emits carry the full
        // multi-turn billable total (each OpenAI API call is billed independently -
        // accumulating is required for correct credit attribution).
        await this.complete(
          model,
          keepTools ? messages : stripToolDependentMessages(messages),
          {
            ...options,
            tools: keepTools ? options.tools : undefined,
            // First-turn-only tool_choice: after tools run, let the model synthesize.
            tool_choice: 'auto',
            _internal: {
              ...options._internal,
              toolCallCount: toolCallCount + 1,
              accumInputTokens: accumInputTokens + inputTokens,
              accumOutputTokens: accumOutputTokens + outputTokens,
              accumCacheReadTokens: accumCacheReadTokens + cachedTokensFromStream,
              accumTurnUsage: appendCacheInclusiveTurn(
                accumTurnUsage,
                inputTokens,
                cachedTokensFromStream,
                outputTokens
              ),
              accumReasoningTokens: addReasoningTokens(accumReasoningTokens, reasoningTokens),
              artifactGuard,
            },
          },
          artifactGuard?.callback ?? callback,
          toolsUsed
        );

        // See anthropicBackend for why only a guard this level created is flushed.
        if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
      } else {
        // Pass tool calls through callback without executing.
        // Terminal leaf - emit accumulated total plus this turn's tokens.
        this.logger.debug(`[Tool Execution] executeTools=false, passing tool calls to callback`);
        await callback([null], {
          ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
          outputTokens: accumOutputTokens + outputTokens,
          turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
          ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, reasoningTokens)),
          toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
          cacheStats,
        });
      }
    }
  }

  private formatMessages(
    messages: IMessage[],
    isO1Model: boolean,
    model: string,
    options: Partial<ICompletionOptions>
  ): OpenAI.ChatCompletionMessageParam[] {
    const filteredMessages = isO1Model ? messages.filter(msg => msg.role !== 'system') : messages;

    // Hoist any caller-supplied `role: 'system'` messages (e.g. org-authority guards,
    // CompanyFactsBinder context) into the lead system message instead of leaving them
    // buried inline in the conversation body. This mirrors AnthropicBackend's
    // consolidateSystemMessages so GPT-5.x weights this context the same way Claude does;
    // leaving it inline causes GPT-5.x to under-weight org context and false-fire
    // prompt-body self-checks like "No client selected".
    // Only hoist string `content`. Stringifying a content-block array or `null` would
    // inject literal JSON (or "null") into the prompt - silent prompt corruption, the exact
    // class of bug this change fixes. System content is a string in practice today.
    const callerSystem = filteredMessages
      .filter(
        (m): m is IMessage & { content: string } =>
          m.role === 'system' && typeof m.content === 'string' && m.content.length > 0
      )
      .map(m => m.content)
      .join('\n\n');
    // The only synthesized text is the shared identity reminder, placed last to mirror the
    // Anthropic adapters. Bare-completion contract (API promptMode raw): synthesize
    // nothing, so the lead message is exactly the caller's own system text, or absent
    // entirely. Also omitted while current_model_details is on the request (see
    // shouldOmitIdentityReminder). Must stay in sync with anthropicBackend / bedrockBackend.
    const mergedContent = shouldOmitIdentityReminder(options)
      ? callerSystem
      : appendIdentityReminder(
          callerSystem,
          buildIdentityReminder(options.modelIdentityId ?? model, options.modelDisplayName)
        );

    const systemMessage: OpenAI.ChatCompletionSystemMessageParam = {
      role: 'system',
      content: mergedContent,
    };

    // Convert B4M standard format (tool_use/tool_result) to OpenAI format (tool_calls/role:tool).
    // Exclude system messages from the body - they are now consolidated into systemMessage above.
    const nonSystemMessages = filteredMessages.filter(m => m.role !== 'system');
    const hasEffectiveMessage = nonSystemMessages.some(message =>
      'tool_calls' in message && Array.isArray(message.tool_calls) && message.tool_calls.length > 0
        ? true
        : typeof message.content === 'string'
          ? message.content.trim().length > 0
          : Array.isArray(message.content) &&
            message.content.some(block => block.type !== 'text' || Boolean(block.text?.trim()))
    );
    if (!hasEffectiveMessage) {
      throw new EmptyConversationError();
    }
    const convertedMessages = convertMessagesToOpenAIFormat(nonSystemMessages);
    const formattedMessages = convertedMessages as OpenAI.ChatCompletionMessageParam[];

    // O1 models take no system message at all (their system content was already stripped
    // from filteredMessages above); every other model gets the consolidated lead message -
    // unless there is nothing to lead with (bare-completion path, no caller system text).
    return isO1Model || !mergedContent ? formattedMessages : [systemMessage, ...formattedMessages];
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
      content: result,
      tool_call_id: tool.id,
    } as unknown as IMessage);
  }

  replaceLastToolResultObservation(messages: IMessage[], toolCallId: string, newObservation: string): void {
    replaceLastToolResultObservationOpenAI(messages, toolCallId, newObservation);
  }

  getLatestToolCallId(messages: IMessage[], toolName: string): string | undefined {
    return getLatestToolCallIdOpenAI(messages, toolName);
  }

  formatTools(tools: ICompletionOptionTools[] = []) {
    return tools.map(tool => ({
      type: 'function' as const,
      function: tool.toolSchema,
    }));
  }

  /**
   * Tool shape for the Responses API - a FLAT function tool (`{type,name,parameters,...}`),
   * unlike Chat Completions' nested `{type:'function', function:{...}}` (see formatTools).
   */
  private formatToolsForResponses(tools: ICompletionOptionTools[] = []): ResponsesTool[] {
    return tools.map(tool => ({
      type: 'function' as const,
      name: tool.toolSchema.name,
      description: tool.toolSchema.description ?? null,
      // FunctionTool.parameters is a JSON-schema object; our schemas already are one.
      parameters: (tool.toolSchema.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>,
      // Match formatTools/Chat behavior - we do not run strict schema validation.
      strict: false,
    }));
  }

  /**
   * Translate Chat-Completions-shaped messages (what formatMessages produces, incl.
   * assistant.tool_calls + role:'tool' from pushToolMessages) into Responses API input
   * items: assistant tool calls become `function_call` items and tool results become
   * `function_call_output` items, linked by `call_id`.
   */
  private toResponsesInput(messages: OpenAI.ChatCompletionMessageParam[]): ResponseInputItem[] {
    const items: ResponseInputItem[] = [];
    for (const m of messages) {
      if (m.role === 'system' || m.role === 'developer') {
        items.push({ role: 'system', content: chatContentToString(m.content) });
      } else if (m.role === 'user') {
        items.push({ role: 'user', content: chatContentToResponsesInput(m.content) });
      } else if (m.role === 'assistant') {
        const text = chatContentToString(m.content);
        if (text) items.push({ role: 'assistant', content: text });
        for (const tc of m.tool_calls ?? []) {
          if (tc.type !== 'function') continue;
          items.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
          });
        }
      } else if (m.role === 'tool') {
        items.push({
          type: 'function_call_output',
          call_id: m.tool_call_id,
          output: chatContentToString(m.content),
        });
      }
    }
    return items;
  }

  /**
   * Resolve reasoning effort for the Responses path. Mirrors the chat path
   * (explicit user preference wins, else auto-classify from query complexity) -
   * but here we KEEP it, since reasoning + tools coexist on /v1/responses.
   */
  private resolveReasoningEffort(model: string, options: Partial<ICompletionOptions>): ReasoningEffort | undefined {
    if (options.reasoningEffort) return options.reasoningEffort;
    const complexity = options.complexity as keyof typeof effortMap | undefined;
    if (complexity && effortMap[complexity]) {
      return (this.usesGPT5EffortMap(model) ? effortMap_GPT5_1_2 : effortMap)[complexity] as ReasoningEffort;
    }
    return undefined;
  }

  /**
   * Completion via OpenAI's `/v1/responses` API (streaming), used for the GPT-5
   * narrator family when tools are present (see RESPONSES_API_TOOL_MODELS). Unlike
   * `/v1/chat/completions`, this endpoint reliably emits real tool calls for reasoning
   * models while keeping `reasoning_effort`. It reuses the same tool-execution +
   * recursion loop as `complete()`: after tools run, results are pushed onto `messages`
   * and we recurse via `complete()` - a reasoning model with tools re-routes here; the
   * terminal (tools-dropped) synthesis turn falls through to the streaming chat path.
   *
   * Streaming: text is forwarded token-by-token via `response.output_text.delta`
   * events (matching the chat path's per-chunk callback contract), and the terminal
   * `response.completed`/`incomplete` event carries the full `Response` (usage +
   * output items) that the tool-handling tail below consumes exactly as the
   * non-streaming path did.
   */
  private async completeViaResponses(
    model: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>,
    callback: (text: (string | null | undefined)[], completionInfo: CompletionInfo) => Promise<void>,
    toolsUsed: Array<RecordableToolUse> = []
  ): Promise<void> {
    const priorToolFailure = toolsUsed.some(t => t.success === false);
    const toolCallCount = options._internal?.toolCallCount ?? 0;
    // Always set by complete() before it routes here.
    const requestStartedAt = options._internal?.requestStartedAt ?? Date.now();
    const accumInputTokens = options._internal?.accumInputTokens ?? 0;
    const accumOutputTokens = options._internal?.accumOutputTokens ?? 0;
    const accumCacheReadTokens = options._internal?.accumCacheReadTokens ?? 0;
    const accumTurnUsage = options._internal?.accumTurnUsage;
    const accumReasoningTokens = options._internal?.accumReasoningTokens;

    // Reuse the chat-path message formatting (system consolidation + B4M->OpenAI
    // conversion), then translate to Responses input items.
    const chatMessages = this.formatMessages(messages, false, model, options);
    const input = this.toResponsesInput(chatMessages);
    const reasoningEffort = this.resolveReasoningEffort(model, options);

    const params: ResponseCreateParamsStreaming = {
      model,
      input,
      stream: true,
      // Stateless: we resend the full translated history each turn (matching the chat
      // path's rebuild-from-messages recursion), so no server-side conversation state.
      store: false,
      ...(options.tools?.length ? { tools: this.formatToolsForResponses(options.tools) } : {}),
      ...(reasoningEffort
        ? {
            reasoning: {
              effort: reasoningEffort as NonNullable<ResponseCreateParamsStreaming['reasoning']>['effort'],
            },
          }
        : {}),
      ...(options.maxTokens ? { max_output_tokens: floorOutputBudget(options.maxTokens) } : {}),
      ...(mapToolChoiceForResponses(options.tool_choice) !== undefined
        ? { tool_choice: mapToolChoiceForResponses(options.tool_choice) }
        : {}),
      ...(this._endUserId ? { safety_identifier: this._endUserId } : {}),
    };

    // withRetry wraps stream establishment only; a mid-stream failure surfaces during
    // iteration below and is not retried (mirrors the chat streaming path).
    const roundStart = Date.now();
    let firstChunkAt: number | null = null;
    const evaluation = options._internal?.evaluation;
    if (evaluation) {
      const info = this._dispatch.for(model);
      if (!info) throw new BadRequestError('Evaluation model metadata missing.');
      assertEvaluationTextWire(params);
      assertEvaluationWireBound(params, info.contextWindow);
      await evaluation.admit(info, params.model ?? '', params.max_output_tokens ?? 0);
    }
    let activeAttemptId: string | undefined;
    const thinkingMeter = options._internal?.thinkingMeter;
    const stream = await withRetry(
      async () => {
        thinkingMeter?.callStarted({
          maxOutputTokens: params.max_output_tokens ?? undefined,
          pace: thinksBeforeAnswering(reasoningEffort) ? RESPONSES_THINKING_PACE : undefined,
        });
        const capture = this.usageCapture.getStore();
        const attemptId = capture?.begin(randomUUID(), this.api.baseURL, model);
        try {
          const stream = await this.api.responses.create(params, {
            signal: options.abortSignal,
            ...(evaluation ? { maxRetries: 0 } : {}),
          });
          activeAttemptId = attemptId;
          return stream;
        } catch (error) {
          capture?.failed(attemptId);
          throw error;
        }
      },
      {
        maxRetries: evaluation ? 0 : 3,
        initialDelayMs: 500,
        maxDelayMs: 10000,
        jitterFactor: 0.25,
        isRetryable: err => isRetryableError(err) && !isUserInitiatedAbort(err, options.abortSignal),
        logger: this.logger,
        abortSignal: options.abortSignal,
        onRetry: ({ error, delayMs }) => options._internal?.turnTelemetry?.onRetry({ error, delayMs, model }),
      }
    ).then(r => r.result);

    // Stream text deltas live; capture the terminal Response for usage + tool handling.
    // Usage is only known at the terminal event, so per-delta emits carry the running
    // accumulators (this turn's tokens stay 0 until the final frame) - the same
    // assign-not-add pattern the chat path relies on for cross-turn totals.
    let finalResponse: OpenAIResponse | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    // Named to match the chat streaming path: this turn's cache reads, known only at
    // the terminal Response, so the per-delta emits below carry 0 for it.
    let cachedTokensFromStream = 0;
    // This round's visible answer text, for shouldEndTurnAfterTools.
    let streamedRoundText = '';
    for await (const event of stream) {
      firstChunkAt ??= Date.now();
      options._internal?.turnTelemetry?.onStreamEvent?.(responsesEventKind(event));
      thinkingMeter?.streamOpened();
      if (event.type === 'response.output_text.delta') {
        thinkingMeter?.answerStarted();
        streamedRoundText += event.delta;
        await callback([event.delta], {
          ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
          outputTokens: accumOutputTokens + outputTokens,
          turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
          ...reasoningTokensField(accumReasoningTokens),
          toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        });
      } else if (event.type === 'response.output_item.added' && event.item.type === 'function_call') {
        thinkingMeter?.answerStarted();
        await callback([], {
          ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
          outputTokens: accumOutputTokens + outputTokens,
          turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
          ...reasoningTokensField(accumReasoningTokens),
          toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
          toolStarted: { name: event.item.name, id: event.item.call_id },
        });
      } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        finalResponse = event.response;
        thinkingMeter?.callFinished();
        this.usageCapture
          .getStore()
          ?.terminal(activeAttemptId, event.response, event.type === 'response.completed' ? 'completed' : 'incomplete');
      } else if (event.type === 'response.failed') {
        this.usageCapture.getStore()?.terminal(activeAttemptId, event.response, 'failed');
        throw new Error(
          `OpenAI Responses stream failed for ${model}: ${event.response.error?.message ?? 'unknown error'}`
        );
      } else if (event.type === 'error') {
        throw new Error(`OpenAI Responses stream error for ${model}: ${event.message}`);
      }
      // Every other event (response.function_call_arguments.delta, reasoning summary events,
      // etc.) is intentionally ignored: the terminal Response captured
      // above carries fully-assembled output items, so function_call arguments and reasoning are
      // read from finalResponse below. Do NOT also accumulate tool arguments from the *.delta
      // events here - that would double-append against the terminal item's complete arguments.
    }
    const modelDoneAt = Date.now();

    if (!finalResponse) {
      // The openai SDK swallows an abort mid-SSE and ends the iterator quietly; surface it as an
      // AbortError so a user Stop ends as a stop, not a failure.
      if (options.abortSignal?.aborted) {
        const abortError = new Error('Request aborted');
        abortError.name = 'AbortError';
        throw abortError;
      }
      throw new ResponsesStreamTruncatedError(model);
    }

    if (evaluation) {
      const answered = finalResponse;
      await reconcileAfterDispatch(
        evaluation,
        () => {
          const usage = answered.usage;
          if (!usage || answered.model !== model) throw new Error('Evaluation provider identity or usage missing');
          const cachedTokens = usage.input_tokens_details?.cached_tokens;
          const reasoningTokens = usage.output_tokens_details?.reasoning_tokens;
          if (cachedTokens === undefined || reasoningTokens === undefined)
            throw new Error('Evaluation cache or reasoning usage missing');
          return {
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
            cacheReadTokens: cachedTokens,
            reasoningTokens,
          };
        },
        this.logger
      );
    }
    inputTokens = finalResponse.usage?.input_tokens ?? 0;
    outputTokens = finalResponse.usage?.output_tokens ?? 0;
    const reasoningTokens = reasoningTokensFromUsage(finalResponse.usage);
    // The Responses API nests cached tokens under input_tokens_details (not
    // prompt_tokens_details), and like the chat path counts them INSIDE input_tokens.
    cachedTokensFromStream = cachedTokensFromUsage(
      finalResponse.usage as unknown as Record<string, unknown> | undefined
    );

    const functionCalls = finalResponse.output.filter(
      (item): item is Extract<ResponseOutputItem, { type: 'function_call' }> => item.type === 'function_call'
    );

    // Terminal turn - no tool calls. Text was already delivered via the delta events
    // above, so emit a final metadata-only frame carrying the true usage + stopReason.
    if (functionCalls.length === 0) {
      // The Responses API reports truncation via incomplete_details rather than a
      // per-choice finish_reason string; map it onto the same stopReason vocabulary
      // the chat-completions path uses.
      const stopReason = normalizeOpenAIResponsesStopReason(finalResponse.incomplete_details?.reason);
      logToolRound(this.logger, {
        model,
        round: toolCallCount,
        msToFirstChunk: firstChunkAt === null ? null : firstChunkAt - roundStart,
        modelMs: modelDoneAt - roundStart,
        roundMs: Date.now() - roundStart,
        sinceRequestMs: Date.now() - requestStartedAt,
        stopReason: finalResponse.incomplete_details?.reason ?? finalResponse.status ?? null,
        tools: [],
      });
      await callback([], {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, reasoningTokens)),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        ...(stopReason ? { stopReason } : {}),
      });
      return;
    }

    // Record every call for usage/telemetry (mirrors the chat path).
    for (const fc of functionCalls) {
      toolsUsed.push({ name: fc.name, arguments: fc.arguments, id: fc.call_id });
    }

    // executeTools === false: surface the calls without running them.
    if (options.executeTools === false) {
      await callback([null], {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, reasoningTokens)),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
      });
      return;
    }

    // Resolve executable tools from the (sentinel-wrapped) option tools so uiSideEffects
    // and streaming callbacks fire exactly as they do on the chat path.
    type ResolvedTool = {
      callId: string;
      name: string;
      args: string;
      parsed: Record<string, unknown>;
      toolFn: (p: Record<string, unknown>) => Promise<{ toString(): string }>;
      isMcpTool: boolean;
    };
    const resolved: ResolvedTool[] = [];
    for (const fc of functionCalls) {
      const toolDef = options.tools?.find(t => t.toolSchema.name === fc.name);
      if (!toolDef?.toolFn) continue;
      try {
        resolved.push({
          callId: fc.call_id,
          name: fc.name,
          args: fc.arguments,
          parsed: fc.arguments ? JSON.parse(fc.arguments) : {},
          toolFn: toolDef.toolFn,
          isMcpTool: toolDef._isMcpTool ?? false,
        });
      } catch {
        this.logger.warn(`JSON parse error for ${fc.name} arguments (Responses path)`);
        recordToolResult(
          toolsUsed,
          { id: fc.call_id, name: fc.name },
          'Error: Tool arguments were malformed and could not be parsed.',
          false
        );
      }
    }

    type ToolPayload = { callId: string; name: string; args: string; result: { toString(): string } };
    const parallelEnabled = options.parallelToolExecution !== false;
    this.logger.debug('[Tool Execution] Executing tools (OpenAI Responses)', {
      mode: parallelEnabled && resolved.length > 1 ? 'parallel' : 'sequential',
      toolNames: resolved.map(t => t.name),
    });
    const batchOutcomes = await executeToolsBatch<ToolPayload>(
      resolved.map(r => async () => {
        this.logger.debug('Using tool:', r.name);
        const result = await r.toolFn(r.parsed);
        return { callId: r.callId, name: r.name, args: r.args, result };
      }),
      { parallel: parallelEnabled, maxConcurrency: options.maxParallelTools }
    );

    // This path never streams a tool's artifact live (unlike the chat-completions paths above,
    // which push it through handleToolResultStreaming) - the client renders it via a separate
    // services-layer extraction from the recorded tool result instead. The guard still needs to
    // know an artifact was delivered THAT way, or it can't recognize the model reconstructing the
    // same tag from the tool call's own arguments (it retains them in context) as an echo when it
    // shows up in the synthesis reply below - so markDelivered records the markup without
    // re-sending it. See the non-streaming branch above for why the shared artifactGuard exists.
    const inheritedArtifactGuard = options._internal?.artifactGuard;
    let artifactGuard = inheritedArtifactGuard;

    const roundMessagesStart = messages.length;
    for (let i = 0; i < batchOutcomes.length; i++) {
      const outcome = batchOutcomes[i];
      const r = resolved[i];
      if (outcome.ok) {
        const rawResult = outcome.result.result.toString();
        const delivered = hasDeliverablePinnedArtifact(r.name, rawResult, declaredArtifactType(options.tools, r.name));
        if (delivered) {
          if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
          artifactGuard.markDelivered(rawResult);
        }
        // This path never streams, but an emitter's artifact still reaches the user via tool_result
        // extraction in services sharedToolBuilder; strip it so GPT cannot echo a second copy.
        const resultStr = stripUnstreamedToolResult(r.name, rawResult, delivered);
        recordToolResult(toolsUsed, { id: r.callId, name: r.name }, resultStr, true);
        this.pushToolMessages(messages, { id: r.callId, name: r.name, parameters: r.args }, resultStr);
      } else {
        if (outcome.error instanceof PermissionDeniedError) throw outcome.error;
        // The tool layer leaves the failure log to the adapter: warn for expected refusals, error otherwise.
        this.logger[toolFailureLogLevel(outcome.error)]('[Tool Execution] Tool failed', {
          toolName: r.name,
          error: outcome.error instanceof Error ? outcome.error.message : 'Unknown error',
        });
        const errorMsg = stripToolArtifactMarkup(
          `Error processing ${r.name} tool: ${
            outcome.error instanceof Error ? outcome.error.message : 'Unknown error'
          }`,
          ARTIFACT_REMOVED_PLACEHOLDER
        );
        recordToolResult(toolsUsed, { id: r.callId, name: r.name }, errorMsg, false);
        this.pushToolMessages(messages, { id: r.callId, name: r.name, parameters: r.args }, errorMsg);
      }
    }

    attachPreToolText(messages, roundMessagesStart, streamedRoundText);

    const anyMcpTool = resolved.some(r => r.isMcpTool);

    const requestedToolNames = functionCalls.map(fc => fc.name);
    logToolRound(this.logger, {
      model,
      round: toolCallCount,
      msToFirstChunk: firstChunkAt === null ? null : firstChunkAt - roundStart,
      modelMs: modelDoneAt - roundStart,
      roundMs: Date.now() - roundStart,
      sinceRequestMs: Date.now() - requestStartedAt,
      stopReason: finalResponse.incomplete_details?.reason ?? finalResponse.status ?? null,
      tools: summarizeToolOutcomes(
        batchOutcomes.map((outcome, i) => ({
          ok: outcome.ok,
          name: resolved[i].name,
          result: outcome.ok ? outcome.result.result : undefined,
        }))
      ),
    });

    if (shouldEndTurnAfterTools(requestedToolNames, options.tools, streamedRoundText)) {
      this.logger.info('[Tool Execution] Ending turn: answer already streamed, only end-of-turn tools ran', {
        model,
        toolsExecuted: requestedToolNames,
      });
      await (artifactGuard?.callback ?? callback)([], {
        ...splitCacheInclusiveInput(accumInputTokens + inputTokens, accumCacheReadTokens + cachedTokensFromStream),
        outputTokens: accumOutputTokens + outputTokens,
        ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, reasoningTokens)),
        turnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
        toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
        stopReason: 'tool_use',
      });
      if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
      return;
    }

    // Recurse. Tool results are now in `messages`; carry this turn's tokens forward so
    // the terminal emit reports the full multi-turn billable total. Drop tools for the
    // synthesis turn (unless MCP, which chains, or a first failure) - mirrors the chat path.
    const keepTools = keepToolsForNextRound(anyMcpTool, priorToolFailure, toolsUsed);
    await this.complete(
      model,
      keepTools ? messages : stripToolDependentMessages(messages),
      {
        ...options,
        tools: keepTools ? options.tools : undefined,
        tool_choice: 'auto',
        _internal: {
          ...options._internal,
          toolCallCount: toolCallCount + 1,
          accumInputTokens: accumInputTokens + inputTokens,
          accumOutputTokens: accumOutputTokens + outputTokens,
          accumCacheReadTokens: accumCacheReadTokens + cachedTokensFromStream,
          accumTurnUsage: appendCacheInclusiveTurn(accumTurnUsage, inputTokens, cachedTokensFromStream, outputTokens),
          accumReasoningTokens: addReasoningTokens(accumReasoningTokens, reasoningTokens),
          artifactGuard,
        },
      },
      artifactGuard?.callback ?? callback,
      toolsUsed
    );

    // See anthropicBackend for why only a guard this level created is flushed.
    if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
  }
}

/**
 * Coerce a Chat Completions message `content` (string | content-part array | null)
 * to a plain string for Responses input items that accept text only (system,
 * assistant, tool output). Text parts are concatenated; other parts are dropped.
 * User messages go through chatContentToResponsesInput instead, which keeps images.
 */
function chatContentToString(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (
          part &&
          typeof part === 'object' &&
          'text' in part &&
          typeof (part as { text: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

/**
 * Build a Responses user-message `content` from Chat-Completions-shaped content,
 * keeping image parts as `input_image` items instead of stringifying them away.
 * Returns a plain string when there is nothing but text, so text-only turns keep
 * producing exactly the input they did before.
 */
const RESPONSES_IMAGE_DETAIL = new Set(['low', 'high', 'auto', 'original']);

function chatContentToResponsesInput(content: unknown): string | ResponseInputMessageContentList {
  if (!Array.isArray(content)) return chatContentToString(content);

  const parts: ResponseInputMessageContentList = [];
  let sawImage = false;
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push({ type: 'input_text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const typed = part as { type?: string; text?: unknown; image_url?: { url?: string; detail?: string } };
    if (typed.type === 'image_url' && typed.image_url?.url) {
      sawImage = true;
      const detail = typed.image_url.detail;
      parts.push({
        type: 'input_image',
        image_url: typed.image_url.url,
        // Required by the Responses type; an unrecognized caller-supplied value
        // would otherwise ride through unchecked and get a 400 from the API.
        detail: RESPONSES_IMAGE_DETAIL.has(detail as string)
          ? (detail as 'low' | 'high' | 'auto' | 'original')
          : 'auto',
      });
    } else if (typeof typed.text === 'string') {
      parts.push({ type: 'input_text', text: typed.text });
    }
  }

  return sawImage ? parts : chatContentToString(content);
}

/**
 * Map an ICompletionOptions `tool_choice` to the Responses API shape. Strings
 * ('auto' | 'required' | 'none') pass through; the Chat Completions object form
 * `{ type:'function', function:{ name } }` becomes the Responses form
 * `{ type:'function', name }` so a caller-forced tool still applies (the
 * first-turn-only force works here too - recursion resets tool_choice to 'auto').
 * Returns undefined when there's nothing to forward.
 */
function mapToolChoiceForResponses(
  toolChoice: ICompletionOptions['tool_choice']
): ResponseCreateParamsStreaming['tool_choice'] | undefined {
  if (!toolChoice) return undefined;
  if (typeof toolChoice === 'string') return toolChoice as ResponseCreateParamsStreaming['tool_choice'];
  if (typeof toolChoice === 'object' && (toolChoice as { type?: string }).type === 'function') {
    const fn = toolChoice as { function?: { name?: string }; name?: string };
    const name = fn.function?.name ?? fn.name;
    if (name) return { type: 'function', name };
  }
  return undefined;
}
