import { getAbortAwareRetrySignal, reportUsageOnAbort, retryAbortAware } from './abortAwareRetry';
import type {
  Content,
  GenerateContentConfig,
  GenerateContentParameters,
  GenerateContentResponse,
  GoogleGenAI,
  Part,
  ThinkingLevel,
  Tool,
} from '@google/genai';
import { DEFAULT_MAX_TOOL_CALLS, ICompletionBackend, type CompletionInfo, type ICompletionOptions } from './backend';
import { executeToolsBatch, shouldEndTurnAfterTools, toolFailureLogLevel } from './executeToolsBatch';
import { addReasoningTokens, reasoningTokensField, reasoningTokensFromUsage } from './reasoningTokens';
import { recordToolResult, type RecordableToolUse } from './recordToolResult';
import { Logger } from '@bike4mind/observability';
import {
  EmptyConversationError,
  ChatModels,
  estimateStreamedOutputTokens,
  ImageModels,
  MessageContentImageUrl,
  MessageContentInlineImage,
  ModelBackend,
  PermissionDeniedError,
  stripToolArtifactMarkup,
  ARTIFACT_DELIVERED_PLACEHOLDER,
  ARTIFACT_REMOVED_PLACEHOLDER,
  type CacheUsageStats,
  type IMessage,
  type MessageContentObject,
  type MessageContentText,
  type MessageContentToolResult,
  type MessageContentToolUse,
  type ModelInfo,
  publishesCacheReadRate,
} from '@bike4mind/common';
import { stripToolDependentMessages } from './toolPairingUtils';
import { appendCacheInclusiveTurn, splitCacheInclusiveInput } from './cacheInclusiveUsage';
import { handleToolResultStreaming, createRecursiveArtifactGuard, declaredArtifactType } from './toolStreamingHelper';
import { getCachingAdapter, logCacheStats } from './caching/adapters';
import type { ThinkingPace } from './thinkingMeter';
import { injectJsonSchemaInstruction, isBestEffortJsonSchema } from './responseFormatHelpers';
import { geminiThinkingOutputCap } from './thinkingParams';
import { withAbortListener } from './withAbortListener';
import { isHeadersTimeoutError, isTransportError, retryTransportErrors } from './transportRetry';
import { DispatchModel } from './dispatchModel';
import { normalizeGeminiFinishReason } from './stopReason';
import { appendIdentityReminder, buildIdentityReminder, shouldOmitIdentityReminder } from './identityReminder';

/**
 * Gemini sends nothing until its answer starts, so the clock runs from the request. The overhead and
 * prompt speed take off the time spent connecting and reading the prompt.
 */
const GEMINI_THINKING_PACE: ThinkingPace = {
  tokensPerSecond: 40,
  from: 'request',
  overheadMs: 5_000,
  promptTokensPerSecond: 15_000,
};

// Gemini 3 and 4 require a thought_signature on replayed function calls and take thinkingLevel.
// A new major opts in here deliberately once its request shape is confirmed.
// Matches gemini-3-pro-preview, gemini-3.5-flash, gemini-4-neon, but not a future gemini-30/40 family.
const isGemini3Or4 = (modelId: string) => /^gemini-[34](\D|$)/.test(modelId);

type ToolCall = {
  id: string;
  name: string;
  parameters: Record<string, unknown>;
  thought_signature?: string; // Required by Gemini for function calling
};

type GeminiPart = {
  text?: string;
  thought?: boolean; // reasoning part, not answer text
  functionCall?: {
    name?: string;
    args?: Record<string, unknown>;
  };
  function_call?: {
    name?: string;
    args?: Record<string, unknown>;
  };
  name?: string;
  args?: Record<string, unknown>;
  thoughtSignature?: string;
  thought_signature?: string; // Also support snake_case variant
};

type GeminiCandidate = {
  content?: {
    parts?: GeminiPart[];
  };
  finishReason?: string;
  finishMessage?: string;
};

// Gemini reports thinking tokens apart from candidates but bills them as output.
function geminiOutputTokens(usage: GenerateContentResponse['usageMetadata']): number {
  return (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);
}

export class GeminiBackend implements ICompletionBackend {
  readonly supportsSingleAttempt = true;
  // Built on the first request, so importing llm-adapters does not load @google/genai.
  private _api?: GoogleGenAI;
  private readonly apiKey: string;
  private logger: Logger;
  public currentModel: string = '';
  /** Catalog view of the model being completed; see DispatchModel. */
  private readonly _dispatch = new DispatchModel();

  constructor(apiKey: string, logger?: Logger) {
    this.apiKey = apiKey;
    this.logger = logger ?? new Logger();
  }

  private async api(): Promise<GoogleGenAI> {
    if (!this._api) {
      const { GoogleGenAI } = await import('@google/genai');
      // The SDK calls fetch once when no client retryOptions are set. Leave retries to this adapter.
      this._api ??= new GoogleGenAI({ apiKey: this.apiKey });
    }
    return this._api;
  }

  setDispatchModel(info: ModelInfo): void {
    this._dispatch.set(info);
  }

  /**
   * Helper function to register a tool call and avoid code duplication
   */
  private registerToolCall(
    toolCall: { name?: string; args?: Record<string, unknown> },
    part: GeminiPart,
    toolCalls: ToolCall[],
    toolsUsed: Array<RecordableToolUse>,
    checkDuplicates: boolean = false
  ): void {
    const toolName = toolCall.name ?? 'unknown_tool';
    const toolArgs = toolCall.args as Record<string, unknown>;

    // Enhanced duplicate detection that includes parameters
    if (checkDuplicates) {
      const alreadyAdded = toolCalls.some(
        tc => tc.name === toolName && JSON.stringify(tc.parameters) === JSON.stringify(toolArgs)
      );
      if (alreadyAdded) {
        return;
      }
    }

    // Capture thought_signature in both camelCase and snake_case formats
    const thoughtSignature = part.thoughtSignature || part.thought_signature;

    if (thoughtSignature) {
      this.logger.debug('[Gemini] Captured thought_signature for tool call:', { toolName, hasSignature: true });
    } else {
      this.logger.warn('[Gemini] Missing thought_signature for tool call:', { toolName });
    }

    const toolId = crypto.randomUUID();
    toolCalls.push({
      id: toolId,
      name: toolName,
      parameters: toolArgs,
      thought_signature: thoughtSignature,
    });

    toolsUsed.push({
      name: toolName,
      arguments: JSON.stringify(toolArgs),
      id: toolId,
      ...(thoughtSignature ? { thought_signature: thoughtSignature } : {}),
    });
  }

  async getModelInfo(): Promise<ModelInfo[]> {
    return [
      {
        id: ImageModels.GEMINI_2_5_FLASH_IMAGE,
        type: 'image',
        name: 'Gemini 2.5 Flash Image',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window (same as Gemini 2.5 Flash for text input)
        supportsImageVariation: true,
        // max_tokens = input-prompt truncation threshold (see ImageGeneration/ImageEdit),
        // not per-image output tokens. Per-image output cost (~1290 tok) lives in
        // GeminiImageCostCalculator, not here.
        max_tokens: 32_768,
        can_stream: false,
        pricing: {
          1048576: { input: 0.3 / 1000000, output: 30.0 / 1000000 }, // Input: $0.30/1M tokens (text), Output: $30/1M tokens (1290 tokens per image = $0.039)
        },
        supportsSafetyTolerance: true,
        logoFile: 'Google_logo.png',
        rank: 15,
        releaseDate: '2025-08-26',
        trainingCutoff: '2025-05-01',
        deprecationDate: '2027-03-15',
        description:
          "Google's Gemini 2.5 Flash image generation and editing model (Nano Banana). Supports text-to-image, image editing with natural language, multi-image composition, and character consistency.",
      },
      // Gemini 4
      {
        id: ChatModels.GEMINI_4_NEON,
        type: 'text',
        name: 'Gemini 4 Neon',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window, shared by input, thinking and output
        supportsImageVariation: false,
        max_tokens: 65536, // Max synchronous output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          // Flat rate at every context length; implicit caching only (no cachedContents).
          // @see https://ai.google.dev/gemini-api/docs/pricing
          1048576: { input: 3 / 1000000, output: 15 / 1000000, cache_read: 0.15 / 1000000 }, // $3/1M input, $15/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 3,
        releaseDate: '2026-11-18',
        description:
          "Google's Gemini 4 Neon, a thinking model for agentic and coding work with text, image, audio, video and PDF input.",
      },
      {
        id: ChatModels.GEMINI_4_HYDROGEN,
        type: 'text',
        name: 'Gemini 4 Hydrogen',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65536, // Max output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          // Flat rate at every context length. @see https://ai.google.dev/gemini-api/docs/pricing
          1048576: { input: 1.5 / 1000000, output: 7.5 / 1000000, cache_read: 0.075 / 1000000 }, // $1.50/1M input, $7.50/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 4,
        releaseDate: '2026-11-12',
        description:
          "Google's Gemini 4 Hydrogen, a lower-cost Gemini 4 thinking model with text, image, audio, video and PDF input.",
      },
      {
        id: ChatModels.GEMINI_4_CARBON,
        type: 'text',
        name: 'Gemini 4 Carbon',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 32768, // Max output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          // Flat rate at every context length. @see https://ai.google.dev/gemini-api/docs/pricing
          1048576: { input: 2 / 1000000, output: 10 / 1000000, cache_read: 0.1 / 1000000 }, // $2/1M input, $10/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 4,
        releaseDate: '2026-11-10',
        description:
          "Google's Gemini 4 Carbon, a Gemini 4 thinking model with text, image, audio, video and PDF input.",
      },
      {
        id: ChatModels.GEMINI_4_ARGON,
        type: 'text',
        name: 'Gemini 4 Argon',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 32768, // Max output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          // Flat rate at every context length. @see https://ai.google.dev/gemini-api/docs/pricing
          1048576: { input: 2 / 1000000, output: 10 / 1000000, cache_read: 0.1 / 1000000 }, // $2/1M input, $10/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 4,
        releaseDate: '2026-10-13',
        deprecationDate: '2026-12-15',
        description: "Google's Gemini 4 Argon, a Gemini 4 thinking model with text, image, audio, video and PDF input.",
      },
      // Gemini 3.8
      {
        id: ChatModels.GEMINI_3_8_FLASH,
        type: 'text',
        name: 'Gemini 3.8 Flash',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65536, // Max output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          // @see https://ai.google.dev/gemini-api/docs/pricing
          1048576: { input: 0.75 / 1000000, output: 3.75 / 1000000, cache_read: 0.075 / 1000000 }, // $0.75/1M input, $3.75/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 4,
        releaseDate: '2026-09-02',
        description:
          "Google's Gemini 3.8 Flash, the current Flash model for agentic and coding work at Flash latency and cost.",
      },
      // Gemini 3.5
      {
        id: ChatModels.GEMINI_3_5_FLASH,
        type: 'text',
        name: 'Gemini 3.5 Flash',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65536, // Max output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          // $0.15/1M cache read. Google dropped the model from the live Gemini API page when it
          // deprecated it (2026-10-08); the rate is on the archived page and on Vertex AI's.
          // @see https://web.archive.org/web/20261001232750/https://ai.google.dev/gemini-api/docs/pricing
          // @see https://cloud.google.com/vertex-ai/generative-ai/pricing
          1048576: { input: 1.5 / 1000000, output: 9.0 / 1000000, cache_read: 0.15 / 1000000 }, // $1.50/1M input, $9.00/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 4,
        trainingCutoff: '2025-01-31',
        releaseDate: '2026-05-19',
        description:
          "Google's most intelligent Flash model, delivering sustained frontier performance on agentic and coding tasks, built on state-of-the-art reasoning.",
      },
      {
        id: ChatModels.GEMINI_3_5_FLASH_LITE,
        type: 'text',
        name: 'Gemini 3.5 Flash Lite',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65536, // Max output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          // @see https://ai.google.dev/gemini-api/docs/pricing
          1048576: { input: 0.3 / 1000000, output: 2.5 / 1000000, cache_read: 0.03 / 1000000 }, // $0.30/1M input, $2.50/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 7,
        trainingCutoff: '2026-03-01',
        releaseDate: '2026-07-21',
        description: "Google's Gemini 3.5 Flash Lite, the current low-latency, high-volume Flash-Lite model.",
      },
      // Gemini 3.1
      {
        id: ChatModels.GEMINI_3_1_PRO_PREVIEW,
        type: 'text',
        name: 'Gemini 3.1 Pro Preview',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65536, // Max output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          // @see https://ai.google.dev/gemini-api/docs/pricing
          200000: { input: 2 / 1000000, output: 12 / 1000000, cache_read: 0.2 / 1000000 }, // <=200k
          2097152: { input: 4 / 1000000, output: 18 / 1000000, cache_read: 0.4 / 1000000 }, // >200k
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 5,
        trainingCutoff: '2025-01-31',
        releaseDate: '2026-02-19',
        description:
          "Google's Gemini 3.1 Pro preview for multimodal understanding, delivering richer visuals and deeper interactivity, built on a foundation of state-of-the-art reasoning.",
      },
      {
        id: ChatModels.GEMINI_3_1_FLASH_LITE,
        type: 'text',
        name: 'Gemini 3.1 Flash Lite',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65536, // Max output tokens
        can_stream: true,
        can_think: true, // Supports minimal/low/medium/high thinking levels
        pricing: {
          // $0.025/1M cache read. @see https://ai.google.dev/gemini-api/docs/pricing
          1048576: { input: 0.25 / 1000000, output: 1.5 / 1000000, cache_read: 0.025 / 1000000 }, // $0.25/1M input, $1.50/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 7,
        trainingCutoff: '2025-01-31',
        releaseDate: '2026-05-08',
        description:
          "Google's most cost-efficient Gemini model, optimized for low-latency, high-volume tasks while matching Gemini 2.5 Flash quality across key capabilities.",
      },
      // Gemini 3 pro preview (deprecated: migrate to Gemini 3.1 Pro Preview)
      {
        id: ChatModels.GEMINI_3_PRO_PREVIEW,
        type: 'text',
        name: 'Gemini 3 Pro Preview',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65536, // Max output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          200000: { input: 2 / 1000000, output: 12 / 1000000 }, // <=200k
          2097152: { input: 4 / 1000000, output: 18 / 1000000 }, // >200k
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 5,
        trainingCutoff: '2025-01-31',
        releaseDate: '2025-11-30',
        deprecationDate: '2026-03-09',
        description:
          "Google's Gemini 3 Pro preview for multimodal understanding, delivering richer visuals and deeper interactivity, built on a foundation of state-of-the-art reasoning. Superseded by Gemini 3.1 Pro Preview.",
      },
      // Gemini 3 Flash Preview
      {
        id: ChatModels.GEMINI_3_FLASH_PREVIEW,
        type: 'text',
        name: 'Gemini 3 Flash Preview',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65536, // Max output tokens
        can_stream: true,
        can_think: true,
        pricing: {
          // $0.05/1M cache read. @see https://ai.google.dev/gemini-api/docs/pricing
          2097152: { input: 0.5 / 1000000, output: 3.0 / 1000000, cache_read: 0.05 / 1000000 }, // $0.50/1M input, $3.00/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        // Below the Pro of its own generation (5) and above Flash Lite (7). Sharing Pro's
        // rank left the pair tied on every comparator key and the alphabet put Flash first.
        rank: 6,
        trainingCutoff: '2025-01-31',
        releaseDate: '2025-11-30',
        description:
          "Google's Gemini 3 Flash preview for fast, low-latency multimodal understanding, delivering richer visuals and deeper interactivity, built on a foundation of state-of-the-art reasoning.",
      },
      // Gemini 3 pro image preview
      {
        id: ImageModels.GEMINI_3_PRO_IMAGE_PREVIEW,
        type: 'image',
        name: 'Gemini 3 Pro Image Preview',
        backend: ModelBackend.Gemini,
        contextWindow: 100_000, // 100K context window
        supportsImageVariation: true,
        // For image models, max_tokens is consumed as the input-prompt truncation
        // threshold (ImageGeneration/ImageEdit), not the per-image output token count.
        max_tokens: 32_768,
        can_stream: false,
        pricing: {
          1048576: { input: 0.3 / 1000000, output: 30.0 / 1000000 }, // Input: $0.30/1M tokens (text), Output: $30/1M tokens (1290 tokens per image = $0.039)
        },
        supportsSafetyTolerance: true,
        logoFile: 'Google_logo.png',
        rank: 15,
        releaseDate: '2025-11-30',
        trainingCutoff: '2025-01-31',
        description:
          "Google's Gemini 3 Pro Image preview for high-quality image generation and editing. Superseded by the stable Gemini 3 Pro Image (Nano Banana Pro).",
      },
      // Gemini 3 Pro Image (stable - Nano Banana Pro)
      {
        id: ImageModels.GEMINI_3_PRO_IMAGE,
        type: 'image',
        name: 'Gemini 3 Pro Image',
        backend: ModelBackend.Gemini,
        contextWindow: 131_072, // documented input token limit for Gemini 3.x image models
        supportsImageVariation: true,
        // max_tokens = input-prompt truncation threshold (see ImageGeneration/ImageEdit),
        // not per-image output tokens.
        max_tokens: 32_768,
        can_stream: false,
        pricing: {
          1048576: { input: 2.0 / 1000000, output: 120.0 / 1000000 }, // $2.00/1M input (text/image), $120/1M image output
        },
        supportsSafetyTolerance: true,
        logoFile: 'Google_logo.png',
        rank: 13,
        releaseDate: '2026-05-28',
        trainingCutoff: '2025-01-31',
        description:
          "Google's state-of-the-art image generation and editing model (Nano Banana Pro). Best for complex, multi-turn image generation with reasoning, high accuracy, and up to 4K resolution.",
      },
      // Gemini 3.1 Flash Image (stable - Nano Banana 2)
      {
        id: ImageModels.GEMINI_3_1_FLASH_IMAGE,
        type: 'image',
        name: 'Gemini 3.1 Flash Image',
        backend: ModelBackend.Gemini,
        contextWindow: 131_072, // documented input token limit for Gemini 3.x image models
        supportsImageVariation: true,
        // max_tokens = input-prompt truncation threshold (see ImageGeneration/ImageEdit),
        // not per-image output tokens.
        max_tokens: 32_768,
        can_stream: false,
        pricing: {
          1048576: { input: 0.5 / 1000000, output: 60.0 / 1000000 }, // $0.50/1M input (text/image), $60/1M image output
        },
        supportsSafetyTolerance: true,
        logoFile: 'Google_logo.png',
        rank: 14,
        releaseDate: '2026-05-28',
        trainingCutoff: '2025-01-31',
        description:
          "Google's high-efficiency image generation and editing model (Nano Banana 2). Balances price and performance, and adds 0.5K resolution alongside 1K/2K/4K.",
      },
      //  Gemini 2.5 Models
      {
        id: ChatModels.GEMINI_2_5_PRO,
        type: 'text',
        name: 'Gemini 2.5 Pro',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65536,
        can_stream: true,
        can_think: true,
        pricing: {
          // @see https://ai.google.dev/gemini-api/docs/pricing
          200000: { input: 1.25 / 1000000, output: 10.0 / 1000000, cache_read: 0.125 / 1000000 }, // <=200k
          2097152: { input: 2.5 / 1000000, output: 15.0 / 1000000, cache_read: 0.25 / 1000000 }, // >200k
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 5,
        trainingCutoff: '2025-01-31',
        releaseDate: '2025-06-01',
        deprecationDate: '2026-10-16',
        description:
          "Google's Gemini 2.5 Pro thinking model, capable of reasoning over complex problems in code, math, and STEM, as well as analyzing large datasets, codebases, and documents using long context",
      },
      {
        id: ChatModels.GEMINI_2_5_FLASH,
        type: 'text',
        name: 'Gemini 2.5 Flash',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65_535,
        can_stream: true,
        can_think: true,
        pricing: {
          // $0.03/1M cache read. @see https://ai.google.dev/gemini-api/docs/pricing
          1048576: { input: 0.3 / 1000000, output: 2.5 / 1000000, cache_read: 0.03 / 1000000 }, // $0.30/1M input, $2.50/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 8,
        trainingCutoff: '2025-01-31',
        releaseDate: '2025-06-01',
        // Retired upstream ahead of Google's published 2026-10-16 date: the model now 404s with
        // "no longer available to new users". A past deprecationDate hides it from the picker;
        // resolveDeprecatedModelId upgrades any session/agent still pinned to it.
        deprecationDate: '2026-09-02',
        description:
          "Google's Gemini 2.5 Flash, offering well-rounded price-performance. Best for large scale processing, low-latency, high volume tasks that require thinking, and agentic use cases",
      },
      {
        id: ChatModels.GEMINI_2_5_FLASH_LITE,
        type: 'text',
        name: 'Gemini 2.5 Flash Lite',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 65_535,
        can_stream: true,
        pricing: {
          // $0.01/1M cache read. @see https://ai.google.dev/gemini-api/docs/pricing
          1048576: { input: 0.1 / 1000000, output: 0.4 / 1000000, cache_read: 0.01 / 1000000 }, // $0.10/1M input, $0.40/1M output
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 12,
        trainingCutoff: '2025-01-31',
        releaseDate: '2025-07-01',
        deprecationDate: '2026-10-16',
        description: "Google's fastest flash model optimized for cost-efficiency and high throughput.",
      },
      // Preview/Experimental Models
      {
        id: ChatModels.GEMINI_2_5_PRO_PREVIEW,
        type: 'text',
        name: 'Gemini 2.5 Pro Preview',
        backend: ModelBackend.Gemini,
        contextWindow: 2097152, // 2M context window
        supportsImageVariation: false,
        max_tokens: 8192,
        can_stream: true,
        can_think: true, // Enhanced thinking and reasoning
        pricing: {
          2097152: { input: 1.25 / 1000000, output: 5.0 / 1000000 },
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 20, // Lower rank since stable version is available
        trainingCutoff: '2025-05-01',
        deprecationDate: '2025-12-02',
        description:
          'Preview version of Gemini 2.5 Pro with experimental features. Consider using the stable version for production use.',
      },
      {
        id: ChatModels.GEMINI_2_5_FLASH_PREVIEW,
        type: 'text',
        name: 'Gemini 2.5 Flash Preview',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576, // 1M context window
        supportsImageVariation: false,
        max_tokens: 8192,
        can_stream: true,
        can_think: true, // Adaptive thinking capabilities
        pricing: {
          1048576: { input: 0.075 / 1000000, output: 0.3 / 1000000 }, // Same as 1.5 Flash for now
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        rank: 20, // Lower rank since stable version is available
        deprecationDate: '2026-02-17',
        trainingCutoff: '2025-05-01',
        description:
          'Preview version of Gemini 2.5 Flash with experimental features. Consider using the stable version for production use.',
      },
      {
        id: ChatModels.GEMINI_2_0_FLASH_EXP,
        type: 'text',
        name: 'Gemini 2.0 Flash Experimental',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576,
        supportsImageVariation: false,
        max_tokens: 8192,
        can_stream: true,
        pricing: {
          4000: { input: 0.1 / 1000000, output: 0.4 / 1000000 },
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        deprecationDate: '2025-11-18',
        rank: 50,
        description:
          "Google's experimental Gemini 2.0 model with strong reasoning capabilities. Good for complex reasoning, creative tasks, and detailed analysis.",
      },
      {
        id: ChatModels.GEMINI_1_5_FLASH,
        type: 'text',
        name: 'Gemini 1.5 Flash',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576,
        supportsImageVariation: false,
        max_tokens: 8192,
        can_stream: true,
        pricing: {
          4000: { input: 0.075 / 1000000, output: 0.3 / 1000000 },
        },
        supportsVision: true,
        supportsTools: true,
        logoFile: 'Google_logo.png',
        deprecationDate: '2025-09-04',
        rank: 50,
        description:
          "Google's fast and versatile Gemini 1.5 model optimized for speed and efficiency. Excellent for everyday tasks and general content generation.",
      },
      {
        id: ChatModels.GEMINI_1_5_FLASH_8B,
        type: 'text',
        name: 'Gemini 1.5 Flash 8B',
        backend: ModelBackend.Gemini,
        contextWindow: 1048576,
        supportsImageVariation: false,
        max_tokens: 8192,
        can_stream: true,
        pricing: {
          4000: { input: 0.0375 / 1000000, output: 0.15 / 1000000 },
        },
        supportsVision: true,
        supportsTools: true,
        deprecationDate: '2025-09-04',
        logoFile: 'Google_logo.png',
        rank: 50,
        description:
          "Google's lightweight Gemini 1.5 model with 8B parameters. Cost-effective option for high-volume tasks and lower-intelligence requirements.",
      },
      {
        id: ChatModels.GEMINI_1_5_PRO,
        type: 'text',
        name: 'Gemini 1.5 Pro',
        backend: ModelBackend.Gemini,
        contextWindow: 2097152,
        supportsImageVariation: false,
        max_tokens: 8192,
        can_stream: true,
        pricing: {
          4000: { input: 1.25 / 1000000, output: 5.0 / 1000000 },
        },
        supportsVision: true,
        supportsTools: true,
        deprecationDate: '2025-09-04',
        logoFile: 'Google_logo.png',
        rank: 50,
        description:
          "Google's high-intelligence Gemini 1.5 model with 2M context window. Ideal for complex reasoning tasks requiring deep analysis and long-form content.",
      },
    ];
  }

  /*
   * Perform a completion with the Gemini backend
   * @param model - The model to use
   * @param messages - The messages to send to the model
   * @param options - The options to use for the completion
   * @param callback - The callback to use for the completion
   * @returns A promise that resolves when the completion is complete
   *
   * Notes on what this function needs to do to be "complete" relative
   * to the other backends:
   *
   * - Reformat `messages into Gemini's part type
   * - Incorporate tool requests into the request
   * - If streaming is enabled, stream the response
   * - If streaming is disabled, simply call for completion
   * - In either case, as we receive a response or some chunks, convert the
   *   response and call the callback with the converted chunk
   * - Accumulate inputTokens and outputTokens counts for the completionInfo
   * - Process tool execution(s) from the response, dispatching to the tool(s)
   */
  async complete(
    modelName: string,
    messages: IMessage[],
    options: Partial<ICompletionOptions>,
    callback: (text: (string | null | undefined)[], completionInfo: CompletionInfo) => Promise<void>,
    toolsUsed: Array<RecordableToolUse> = []
  ): Promise<void> {
    const retrySignal = getAbortAwareRetrySignal(options, this.supportsSingleAttempt);
    this.currentModel = modelName;
    // A catalog-only id (one model discovery promoted) is absent from the literal list,
    // so fall back to the record getLlmByModel handed over.
    const modelInfo =
      (await this.getModelInfo()).find(model => model.id === modelName) ?? this._dispatch.for(modelName);
    if (!modelInfo) {
      throw new Error(`Model ${modelName} not found`);
    }

    // Tool chaining safeguard: Track and limit recursive tool calls
    const toolCallCount = options._internal?.toolCallCount ?? 0;

    // Multi-turn token accumulators. Each Gemini API call (every recursive
    // tool round-trip) is billed independently, so we add each turn's usage
    // and emit the running total. cliCompletions' assign-not-add wrappedOnChunk
    // means the last cb's tokens win - emitting accum+thisTurn keeps the
    // running total across recursive turns.
    const accumInputTokens = options._internal?.accumInputTokens ?? 0;
    const accumOutputTokens = options._internal?.accumOutputTokens ?? 0;
    // Cache reads accumulate alongside the CACHE-INCLUSIVE accumInputTokens; usageSoFar splits them.
    const accumCacheReadTokens = options._internal?.accumCacheReadTokens ?? 0;
    const accumTurnUsage = options._internal?.accumTurnUsage;
    // Without a published cache rate the cached tokens stay in inputTokens: getTextModelCost's 0.1x
    // default is Anthropic's discount, not a Gemini price. Gated on the catalog-priced record when
    // there is one, since that is the record settlement and the public quote price with.
    const forwardsCacheReads = publishesCacheReadRate(this._dispatch.for(modelName) ?? modelInfo);
    const accumReasoningTokens = options._internal?.accumReasoningTokens;

    // Tool calls minted by an earlier round of THIS SAME completion chain - exempt from the
    // gemini-3 replayed-history drop guard below, since a live call is a different failure mode
    // (a visible, already-handled Gemini rejection) than a replayed one (a guaranteed-missing
    // signature this backend should degrade gracefully for).
    const liveToolUseIds = new Set(options._internal?.liveToolUseIds ?? []);

    // Check if we've exceeded the tool call limit (only when there are tools to execute).
    // Honor a per-request override (a surface-set maxToolCalls); else the default.
    const maxToolCalls = options._internal?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    if (toolCallCount >= maxToolCalls && options.tools?.length) {
      this.logger.warn(
        `[Gemini] Max tool calls limit (${maxToolCalls}) reached. Disabling tools to prevent infinite loops.`
      );
      // Remove tools when limit is hit and continue, preserving _internal settings
      await this.complete(
        modelName,
        // Tools are going away, so the prompts that order the model to use one have to go with them.
        stripToolDependentMessages(messages),
        {
          ...options,
          tools: undefined,
          _internal: options._internal,
        },
        callback,
        toolsUsed
      );
      return;
    }

    // Best-effort response_format support: Gemini's structured-output
    // mode requires its own schema dialect, so for now we degrade by injecting
    // a system-level JSON Schema instruction and report responseFormatMode:
    // 'best-effort' so callers know to post-validate.
    const messagesWithFormat = injectJsonSchemaInstruction(messages, options.responseFormat);
    const bestEffortFormat = isBestEffortJsonSchema(options.responseFormat);

    const systemMessages = messagesWithFormat.filter(message => message.role === 'system');
    const callerSystemText = systemMessages.map(message => message.content).join('\n');
    // Without the identity tool, the line tells the model which model it is.
    // Empty text plus no reminder still leaves `systemInstruction: undefined` below.
    const systemInstruction = shouldOmitIdentityReminder(options)
      ? callerSystemText
      : appendIdentityReminder(
          callerSystemText,
          buildIdentityReminder(options.modelIdentityId ?? modelName, options.modelDisplayName)
        );

    const nonsystemMessages = messagesWithFormat.filter(message => message.role !== 'system');
    const contents = this.formatMessagesIntoGeminiContent(nonsystemMessages, liveToolUseIds);
    if (contents.length === 0) {
      throw new EmptyConversationError();
    }
    const generationConfig = this.getGenerationConfig(modelInfo, options);

    // Zero or one tools; if one, then all the functionDefinitions are there, up to the
    // limit supported by the model.
    const tools = !options.tools?.length
      ? undefined
      : ([
          {
            functionDeclarations: options.tools!.map(tool => {
              const params = tool.toolSchema.parameters;
              return {
                name: tool.toolSchema.name,
                description: tool.toolSchema.description,
                parameters: {
                  type: params.type.toUpperCase(), // "object" -> "OBJECT"
                  properties: params.properties ? this.sanitizeProperties(params.properties) : params.properties,
                  ...('required' in params && { required: params.required }),
                },
              };
            }),
          },
        ] as Tool[]);

    const request: GenerateContentParameters = {
      model: modelName,
      contents,
      config: {
        systemInstruction: systemInstruction || undefined,
        tools,
        ...generationConfig,
      },
    };

    const toolCalls: ToolCall[] = [];

    // This turn's token counts. Populated inside the streaming and non-streaming
    // branches and read when threading accumulators through the recursive
    // complete() call further down.
    let turnInputTokens = 0;
    let turnOutputTokens = 0;
    let turnReasoningTokens: number | undefined;
    // The cached subset of turnInputTokens (promptTokenCount includes cachedContentTokenCount).
    let turnCacheReadTokens = 0;
    const turnCacheReads = (usage: { cachedContentTokenCount?: number } | undefined) =>
      forwardsCacheReads ? (usage?.cachedContentTokenCount ?? 0) : 0;
    const setTurnUsage = (usage: GenerateContentResponse['usageMetadata']) => {
      turnInputTokens = usage?.promptTokenCount ?? 0;
      turnOutputTokens = geminiOutputTokens(usage);
      turnCacheReadTokens = turnCacheReads(usage);
      turnReasoningTokens = reasoningTokensFromUsage(usage);
    };
    // Running totals plus this turn, and this turn appended to the per-request breakdown.
    const usageSoFar = () => ({
      ...splitCacheInclusiveInput(accumInputTokens + turnInputTokens, accumCacheReadTokens + turnCacheReadTokens),
      outputTokens: accumOutputTokens + turnOutputTokens,
      ...reasoningTokensField(addReasoningTokens(accumReasoningTokens, turnReasoningTokens)),
      turnUsage: appendCacheInclusiveTurn(accumTurnUsage, turnInputTokens, turnCacheReadTokens, turnOutputTokens),
    });
    // This round's visible answer text (thought parts excluded), for shouldEndTurnAfterTools.
    let streamedRoundText = '';
    const api = await this.api();

    if (options.stream) {
      // Read by the catch below: usage and output seen while the stream loop was still open.
      let streamLoopOpen = true;
      let streamedChars = 0;
      let latestUsage: GenerateContentResponse['usageMetadata'];
      const thinkingMeter = options._internal?.thinkingMeter;
      try {
        // @google/genai ignores a signal that is already aborted, so the request would still go out.
        if (options.abortSignal?.aborted) throw new Error('Request aborted');
        const result = await retryTransportErrors(
          () => {
            thinkingMeter?.callStarted({
              maxOutputTokens: request.config?.maxOutputTokens,
              // Thinking off is never timed, though no off switch goes out to Gemini.
              pace: modelInfo.can_think && options.thinking?.enabled !== false ? GEMINI_THINKING_PACE : undefined,
            });
            return api.models.generateContentStream({
              ...request,
              config: { ...request.config, abortSignal: options.abortSignal },
            });
          },
          { logger: this.logger, label: 'GeminiBackend', abortSignal: options.abortSignal }
        );

        let lastChunk: any = null;
        for await (const chunk of result) {
          if (chunk.usageMetadata) {
            latestUsage = chunk.usageMetadata;
            if (latestUsage.thoughtsTokenCount || latestUsage.candidatesTokenCount) thinkingMeter?.callFinished();
          }
          // Check for abort signal
          if (options.abortSignal?.aborted) {
            throw new Error('Request aborted');
          }

          lastChunk = chunk;
          const streamedText: string[] = [];
          chunk.candidates?.forEach((candidate: GeminiCandidate, i: number) => {
            if (!candidate.content?.parts?.length) {
              return;
            }

            // Iterate through ALL parts, not just parts[0]
            // A chunk can have multiple parts (text, functionCall, etc.)
            candidate.content.parts.forEach((part: GeminiPart, _partIndex: number) => {
              if (part.thought) thinkingMeter?.thinkingText(part.text?.length ?? 0);
              else thinkingMeter?.answerStarted();
              if (part.text) {
                // Gemini already sends incremental text deltas, not accumulated text
                // Accumulate text if multiple parts have text
                streamedText[i] = (streamedText[i] || '') + part.text;
                if (!part.thought) streamedRoundText += part.text;
                streamedChars += part.text.length;
              }
              const callArgs = (part.functionCall ?? part.function_call)?.args;
              if (callArgs) streamedChars += JSON.stringify(callArgs).length;

              // Check for functionCall in various possible formats
              if (part.functionCall) {
                this.registerToolCall(part.functionCall, part, toolCalls, toolsUsed);
              }

              // Also check for function_call (snake_case variant)
              if (part.function_call) {
                this.registerToolCall(part.function_call, part, toolCalls, toolsUsed);
              }

              // Check if the part itself is a function call (some APIs structure it differently)
              if (part.name && part.args && !part.text) {
                this.registerToolCall({ name: part.name, args: part.args }, part, toolCalls, toolsUsed);
              }
            });
          });

          // Only call callback if we have new text to send
          if (streamedText.some(text => text)) {
            await callback(streamedText, { toolsUsed });
          }
        }

        streamLoopOpen = false;
        thinkingMeter?.callFinished();

        // At completion, send token usage info but NO text (already streamed)
        // IMPORTANT: Gemini may send function calls ONLY in the final chunk
        if (lastChunk) {
          this.logger.debug('[Gemini] Gemini final chunk structure:', {
            hasCandidates: !!lastChunk.candidates,
            candidatesCount: lastChunk.candidates?.length,
            finishReason: lastChunk.candidates?.[0]?.finishReason,
            finishMessage: lastChunk.candidates?.[0]?.finishMessage,
            usageMetadata: lastChunk.usageMetadata,
          });

          // Check final chunk for function calls (they might only appear here)
          lastChunk.candidates?.forEach((candidate: GeminiCandidate, _i: number) => {
            if (candidate.content?.parts) {
              candidate.content.parts.forEach((part: GeminiPart, _partIndex: number) => {
                if (part.functionCall) {
                  // Use enhanced duplicate detection for final chunk
                  this.registerToolCall(part.functionCall, part, toolCalls, toolsUsed, true);
                }
              });
            }
          });

          // Extract cache stats if caching is enabled (Gemini caching is automatic)
          const cacheStrategy = options.cacheStrategy;
          let cacheStats: CacheUsageStats | undefined;
          if (cacheStrategy?.enableCaching && lastChunk.usageMetadata) {
            const adapter = getCachingAdapter(ModelBackend.Gemini);
            cacheStats = adapter.extractCacheStats(lastChunk as Record<string, unknown>, modelName);

            if (cacheStats) {
              logCacheStats(this.logger, cacheStats, { streaming: true });
            }
          }

          setTurnUsage(lastChunk.usageMetadata);
          const finishReason = normalizeGeminiFinishReason(lastChunk.candidates?.[0]?.finishReason);
          // Emit accum + this turn's tokens. When the call recurses below,
          // the inner call's terminal emit will overwrite this with the full
          // multi-turn total via the same accum+thisTurn shape.
          await callback([], {
            ...usageSoFar(),
            toolsUsed,
            cacheStats,
            ...(bestEffortFormat ? { responseFormatMode: 'best-effort' as const } : {}),
            ...(finishReason ? { stopReason: finishReason } : {}),
          });
        }

        // Execute tools immediately if present (similar to OpenAI/XAI/Bedrock backends)
        // This ensures the tool results and final answer appear in the same stream
        if (toolCalls.length > 0 && options.tools?.length) {
          this.logger.debug('[Gemini] Executing tools immediately:', {
            tools: toolCalls.map(tc => tc.name),
          });

          // Check if we should execute tools or just report them
          if (options.executeTools !== false) {
            // Default behavior: execute tools and recurse
            // CRITICAL: For parallel tool calls, create ONE assistant message with ALL tool_use items
            // Per Gemini API docs: only the FIRST tool call gets thought_signature in parallel calls
            const assistantMessage: IMessage = {
              role: 'assistant',
              content: toolCalls.map((toolCall, index) => ({
                type: 'tool_use',
                id: toolCall.id,
                name: toolCall.name,
                input: toolCall.parameters,
                // Only first tool call gets thought_signature (Gemini 3 requirement for parallel calls)
                thought_signature: index === 0 ? toolCall.thought_signature : undefined,
              })),
            } as IMessage;

            messages.push(assistantMessage);

            // Resolve which tool calls have a registered toolFn
            const resolvedCalls = toolCalls
              .map(toolCall => ({
                toolCall,
                toolFn: options.tools!.find(t => t.toolSchema.name === toolCall.name)?.toolFn,
              }))
              .filter((entry): entry is typeof entry & { toolFn: NonNullable<typeof entry.toolFn> } => {
                if (!entry.toolFn) {
                  this.logger.warn(`[Gemini] Tool ${entry.toolCall.name} not found`);
                  return false;
                }
                return true;
              });

            // Execute tools - parallel by default, sequential when opted out
            const parallelEnabled = options.parallelToolExecution !== false;

            type ToolPayload = { toolCall: (typeof toolCalls)[number]; result: { toString(): string } };

            this.logger.debug('[Gemini] Executing tools (streaming)', {
              mode: parallelEnabled && resolvedCalls.length > 1 ? 'parallel' : 'sequential',
              tools: resolvedCalls.map(e => e.toolCall.name),
            });

            const batchOutcomes = await executeToolsBatch<ToolPayload>(
              resolvedCalls.map(({ toolCall, toolFn }) => async () => {
                const result = await toolFn(toolCall.parameters);
                return { toolCall, result };
              }),
              { parallel: parallelEnabled, maxConcurrency: options.maxParallelTools }
            );

            type ToolOutcome =
              | { ok: true; toolCall: (typeof toolCalls)[number]; result: { toString(): string } }
              | { ok: false; toolCall: (typeof toolCalls)[number]; error: unknown };

            const outcomes: ToolOutcome[] = batchOutcomes.map((outcome, i) =>
              outcome.ok
                ? { ok: true as const, ...outcome.result }
                : { ok: false as const, toolCall: resolvedCalls[i].toolCall, error: outcome.error }
            );

            // The single shared guard for this whole recursive chain - reused unchanged if an
            // earlier level already created one, so a CHAINED tool call's artifact and any text
            // buffered ahead of it stay in one true generation order. See anthropicBackend and
            // createRecursiveArtifactGuard for the same pattern.
            const inheritedArtifactGuard = options._internal?.artifactGuard;
            let artifactGuard = inheritedArtifactGuard;

            // Track artifact streaming: the model can echo the tool's own <artifact> tag back
            // in its final reply once it reads it from the tool_result JSON, and the reply
            // parser would render that echo as a second, empty card - strip it from history
            // (below) and, as a backstop, from the recursive completion's buffered text
            // (after the loop). See anthropicBackend for the same pattern.
            // Inject results in original order (Gemini requires matching tool_use order)
            for (const outcome of outcomes) {
              if (outcome.ok) {
                let thisToolHadArtifact = false;

                // Stream tool results for artifact-generating tools (like recharts)
                await handleToolResultStreaming(
                  outcome.toolCall.name,
                  outcome.result,
                  async (results, artifactInfo) => {
                    thisToolHadArtifact = true;
                    if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
                    await artifactGuard.emitArtifact(results, { toolsUsed, ...artifactInfo });
                  },
                  declaredArtifactType(options.tools, outcome.toolCall.name)
                );

                // Strip artifact markup from every tool result, not only the ones that
                // streamed, so the model never sees markup it could echo into its reply.
                const sanitizedResult = stripToolArtifactMarkup(
                  outcome.result.toString(),
                  thisToolHadArtifact ? ARTIFACT_DELIVERED_PLACEHOLDER : ARTIFACT_REMOVED_PLACEHOLDER
                );
                const resultContent = JSON.stringify({ result: sanitizedResult });
                recordToolResult(
                  toolsUsed,
                  { id: outcome.toolCall.id, name: outcome.toolCall.name },
                  resultContent,
                  true
                );

                // Push tool result to conversation history
                messages.push({
                  role: 'tool',
                  content: [
                    {
                      type: 'tool_result',
                      content: resultContent,
                      tool_use_id: outcome.toolCall.id,
                    },
                  ],
                } as IMessage);
              } else {
                if (outcome.error instanceof PermissionDeniedError) throw outcome.error;

                this.logger[toolFailureLogLevel(outcome.error)](
                  `[Gemini] Error executing tool ${outcome.toolCall.name}:`,
                  outcome.error
                );
                // Strip too - matches the success path above (openaiBackend does the same for
                // its error branch) so an error message can't carry echoable artifact markup.
                const errorContent = JSON.stringify({
                  error: stripToolArtifactMarkup(
                    outcome.error instanceof Error ? outcome.error.message : 'Unknown error',
                    ARTIFACT_REMOVED_PLACEHOLDER
                  ),
                });
                recordToolResult(
                  toolsUsed,
                  { id: outcome.toolCall.id, name: outcome.toolCall.name },
                  errorContent,
                  false
                );
                // Push error as tool result
                messages.push({
                  role: 'tool',
                  content: [
                    {
                      type: 'tool_result',
                      content: errorContent,
                      tool_use_id: outcome.toolCall.id,
                    },
                  ],
                } as IMessage);
              }
            }

            if (
              shouldEndTurnAfterTools(
                toolCalls.map(tc => tc.name),
                options.tools,
                streamedRoundText
              )
            ) {
              this.logger.info('[Tool Execution] Ending turn: answer already streamed, only end-of-turn tools ran', {
                model: modelName,
                toolsExecuted: toolCalls.map(tc => tc.name),
              });
              // Same terminal shape as the no-tool end of turn: accum + this turn's tokens.
              await (artifactGuard?.callback ?? callback)([], {
                toolsUsed,
                ...usageSoFar(),
                stopReason: 'tool_use',
              });
              if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
              return;
            }

            // Add newline separator before recursive call to ensure proper markdown rendering
            await callback(['\n\n'], { toolsUsed });

            // Recursively call complete to get the final response with tool results
            // This ensures the answer appears in the same stream.
            // Carry this turn's tokens forward so the terminal recursive call
            // emits the full multi-turn billable total to cb.
            await this.complete(
              modelName,
              messages,
              {
                ...options,
                _internal: {
                  ...options._internal,
                  toolCallCount: toolCallCount + 1,
                  accumInputTokens: accumInputTokens + turnInputTokens,
                  accumOutputTokens: accumOutputTokens + turnOutputTokens,
                  accumCacheReadTokens: accumCacheReadTokens + turnCacheReadTokens,
                  accumTurnUsage: usageSoFar().turnUsage,
                  accumReasoningTokens: addReasoningTokens(accumReasoningTokens, turnReasoningTokens),
                  liveToolUseIds: [...liveToolUseIds, ...toolCalls.map(tc => tc.id)],
                  artifactGuard,
                },
              },
              artifactGuard?.callback ?? callback,
              toolsUsed
            );

            // See anthropicBackend for why only a guard this level created is flushed.
            if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
          } else {
            // New behavior: just pass tool calls through callback, don't execute.
            // Terminal leaf - re-emit accum+thisTurn so the last cb carries the totals.
            this.logger.debug('[Gemini] Gemini executeTools=false, passing tool calls to callback');
            await callback([null], { ...usageSoFar(), toolsUsed });
          }
          return; // Exit early since we've handled everything
        }
      } catch (error) {
        // Check if error is due to abort signal
        if (options.abortSignal?.aborted || (error as Error).message.includes('aborted')) {
          // Only an abort inside the stream loop: past it the turn's usage is already emitted,
          // and an abort in tool execution or the recursive call is accounted for there.
          if (streamLoopOpen && options.abortSignal?.aborted) {
            setTurnUsage(latestUsage);
            // Same call-2+ only estimate as anthropicBackend's withAbortedOutputEstimate: on a first
            // call ChatCompletionProcess estimates the whole reply itself.
            if (!turnOutputTokens && accumTurnUsage?.length && streamedChars > 0) {
              turnOutputTokens = estimateStreamedOutputTokens(streamedChars, modelName);
            }
            if (turnInputTokens || turnOutputTokens) {
              try {
                await callback([], { ...usageSoFar(), toolsUsed, stopReason: 'aborted' });
              } catch (callbackError) {
                this.logger.warn('[Gemini] Aborted-usage callback failed:', callbackError);
              }
            }
          }
          throw new Error('Request aborted');
        }
        throw error;
      }
    } else {
      try {
        // Setup abort listener for non-streaming requests
        const abortListener = () => {
          // The Google Generative AI SDK doesn't directly support abort signals
          // but we can throw an error when abort is triggered
        };

        // withAbortListener guarantees the listener is removed even if the
        // request throws - removing it only on the success path leaked one
        // listener per failed call on a reused signal.
        // The SDK drops error response headers, so only retry transport failures without an HTTP response.
        const r = retrySignal
          ? await retryAbortAware(
              () => {
                // The SDK retains a listener, so give each attempt a short-lived signal.
                const attempt = new AbortController();
                return withAbortListener(
                  retrySignal,
                  () => attempt.abort(retrySignal.reason),
                  () => {
                    retrySignal.throwIfAborted();
                    return api.models.generateContent({
                      ...request,
                      config: { ...request.config, abortSignal: attempt.signal },
                    });
                  }
                );
              },
              retrySignal,
              {
                isRetryable: error => isTransportError(error) && !isHeadersTimeoutError(error),
                ...(options.retryMode === 'single-attempt' ? { maxAttempts: 1 } : {}),
              }
            )
          : await withAbortListener(options.abortSignal, abortListener, () =>
              retryTransportErrors(() => api.models.generateContent(request), {
                logger: this.logger,
                label: 'GeminiBackend',
                abortSignal: options.abortSignal,
              })
            );

        if (retrySignal?.aborted) {
          const usage = r.usageMetadata;
          const hasUsage = [
            usage?.promptTokenCount,
            usage?.candidatesTokenCount,
            usage?.thoughtsTokenCount,
            usage?.cachedContentTokenCount,
          ].some(count => typeof count === 'number');
          if (hasUsage) setTurnUsage(usage);
          const stopReason = normalizeGeminiFinishReason(r.candidates?.[0]?.finishReason);
          await reportUsageOnAbort(
            retrySignal,
            callback,
            hasUsage ? { ...usageSoFar(), ...(stopReason ? { stopReason } : {}) } : undefined
          );
        }
        if (options.abortSignal?.aborted) throw new Error('Request aborted');

        // Extract cache stats if caching is enabled (Gemini caching is automatic)
        const cacheStrategy = options.cacheStrategy;
        let cacheStats: CacheUsageStats | undefined;
        if (cacheStrategy?.enableCaching && r.usageMetadata) {
          const adapter = getCachingAdapter(ModelBackend.Gemini);
          cacheStats = adapter.extractCacheStats(r as unknown as Record<string, unknown>, modelName);

          if (cacheStats) {
            logCacheStats(this.logger, cacheStats, { streaming: false });
          }
        }

        // Extract text and function calls from non-streaming response
        const textParts: (string | undefined)[] = [];
        r.candidates?.forEach((candidate: GeminiCandidate) => {
          candidate.content?.parts?.forEach((part: GeminiPart) => {
            if (part.text) {
              textParts.push(part.text);
              if (!part.thought) streamedRoundText += part.text;
            }
            if (!retrySignal && part.functionCall) {
              this.registerToolCall(part.functionCall, part, toolCalls, toolsUsed);
            }
            if (!retrySignal && part.function_call) {
              this.registerToolCall(part.function_call, part, toolCalls, toolsUsed);
            }
            if (!retrySignal && part.name && part.args && !part.text) {
              this.registerToolCall({ name: part.name, args: part.args }, part, toolCalls, toolsUsed);
            }
          });
        });

        setTurnUsage(r.usageMetadata);
        const finishReason = normalizeGeminiFinishReason(r.candidates?.[0]?.finishReason);
        // Emit accum + this turn's tokens. The recursive call below (if any)
        // will overwrite via the same accum+thisTurn shape, ending at the
        // full multi-turn billable total.
        await callback(textParts.length ? textParts : [], {
          ...usageSoFar(),
          toolsUsed,
          cacheStats,
          ...(bestEffortFormat ? { responseFormatMode: 'best-effort' as const } : {}),
          ...(finishReason ? { stopReason: finishReason } : {}),
        });
        retrySignal?.throwIfAborted();
      } catch (error) {
        retrySignal?.throwIfAborted();
        // Check if error is due to abort signal
        if (options.abortSignal?.aborted || (error as Error).message.includes('aborted')) {
          throw new Error('Request aborted');
        }
        throw error;
      }
    }

    // For non-streaming mode, handle tool execution separately
    // (Streaming mode already handles tools inline above)
    if (!options.stream && toolCalls.length > 0 && options.tools?.length) {
      this.logger.debug('[Gemini] Executing tools (non-streaming mode):', {
        tools: toolCalls.map(tc => tc.name),
      });

      // Check if we should execute tools or just report them
      if (options.executeTools !== false) {
        // Default behavior: execute tools and recurse
        // CRITICAL: For parallel tool calls, create ONE assistant message with ALL tool_use items
        // Per Gemini API docs: only the FIRST tool call gets thought_signature in parallel calls
        const assistantMessage: IMessage = {
          role: 'assistant',
          content: toolCalls.map((toolCall, index) => ({
            type: 'tool_use',
            id: toolCall.id,
            name: toolCall.name,
            input: toolCall.parameters,
            // Only first tool call gets thought_signature (Gemini 3 requirement for parallel calls)
            thought_signature: index === 0 ? toolCall.thought_signature : undefined,
          })),
        } as IMessage;

        messages.push(assistantMessage);

        // Resolve executable tools
        const resolvedCalls = toolCalls
          .map(toolCall => ({
            toolCall,
            toolFn: options.tools!.find(t => t.toolSchema.name === toolCall.name)?.toolFn,
          }))
          .filter((entry): entry is typeof entry & { toolFn: NonNullable<typeof entry.toolFn> } => {
            if (!entry.toolFn) {
              this.logger.warn(`[Gemini] Tool ${entry.toolCall.name} not found`);
              return false;
            }
            return true;
          });

        // Execute tools - parallel by default, sequential when opted out
        const parallelEnabled = options.parallelToolExecution !== false;

        type ToolPayloadNS = { toolCall: (typeof toolCalls)[number]; result: { toString(): string } };

        this.logger.debug('[Gemini] Executing tools (non-streaming)', {
          mode: parallelEnabled && resolvedCalls.length > 1 ? 'parallel' : 'sequential',
          tools: resolvedCalls.map(e => e.toolCall.name),
        });

        const batchOutcomesNS = await executeToolsBatch<ToolPayloadNS>(
          resolvedCalls.map(({ toolCall, toolFn }) => async () => {
            const result = await toolFn(toolCall.parameters);
            return { toolCall, result };
          }),
          { parallel: parallelEnabled, maxConcurrency: options.maxParallelTools }
        );

        type ToolOutcome =
          | { ok: true; toolCall: (typeof toolCalls)[number]; result: { toString(): string } }
          | { ok: false; toolCall: (typeof toolCalls)[number]; error: unknown };

        const outcomes: ToolOutcome[] = batchOutcomesNS.map((outcome, i) =>
          outcome.ok
            ? { ok: true as const, ...outcome.result }
            : { ok: false as const, toolCall: resolvedCalls[i].toolCall, error: outcome.error }
        );

        // See the streaming branch above for why the shared artifactGuard exists.
        const inheritedArtifactGuard = options._internal?.artifactGuard;
        let artifactGuard = inheritedArtifactGuard;

        // Inject results in original order
        for (const outcome of outcomes) {
          if (outcome.ok) {
            let thisToolHadArtifact = false;

            // Stream tool results for artifact-generating tools (like recharts)
            await handleToolResultStreaming(
              outcome.toolCall.name,
              outcome.result,
              async (results, artifactInfo) => {
                thisToolHadArtifact = true;
                if (!artifactGuard) artifactGuard = createRecursiveArtifactGuard(callback);
                await artifactGuard.emitArtifact(results, { toolsUsed, ...artifactInfo });
              },
              declaredArtifactType(options.tools, outcome.toolCall.name)
            );

            // Strip artifact markup from every tool result, not only the ones that streamed,
            // so the model never sees markup it could echo into its reply.
            const sanitizedResult = stripToolArtifactMarkup(
              outcome.result.toString(),
              thisToolHadArtifact ? ARTIFACT_DELIVERED_PLACEHOLDER : ARTIFACT_REMOVED_PLACEHOLDER
            );
            const resultContent = JSON.stringify({ result: sanitizedResult });
            recordToolResult(toolsUsed, { id: outcome.toolCall.id, name: outcome.toolCall.name }, resultContent, true);

            // Push tool result to conversation history
            messages.push({
              role: 'tool',
              content: [
                {
                  type: 'tool_result',
                  content: resultContent,
                  tool_use_id: outcome.toolCall.id,
                },
              ],
            } as IMessage);
          } else {
            if (outcome.error instanceof PermissionDeniedError) throw outcome.error;
            this.logger[toolFailureLogLevel(outcome.error)](
              `[Gemini] Error executing tool ${outcome.toolCall.name}:`,
              outcome.error
            );
            // Strip too - matches the success path above (openaiBackend does the same for its
            // error branch) so an error message can't carry echoable artifact markup.
            const errorContent = JSON.stringify({
              error: stripToolArtifactMarkup(
                outcome.error instanceof Error ? outcome.error.message : 'Unknown error',
                ARTIFACT_REMOVED_PLACEHOLDER
              ),
            });
            recordToolResult(toolsUsed, { id: outcome.toolCall.id, name: outcome.toolCall.name }, errorContent, false);
            // Push error as tool result
            messages.push({
              role: 'tool',
              content: [
                {
                  type: 'tool_result',
                  content: errorContent,
                  tool_use_id: outcome.toolCall.id,
                },
              ],
            } as IMessage);
          }
        }

        if (
          shouldEndTurnAfterTools(
            toolCalls.map(tc => tc.name),
            options.tools,
            streamedRoundText
          )
        ) {
          this.logger.info('[Tool Execution] Ending turn: answer already sent, only end-of-turn tools ran', {
            model: modelName,
            toolsExecuted: toolCalls.map(tc => tc.name),
          });
          // Same terminal shape as the no-tool end of turn: accum + this turn's tokens.
          await (artifactGuard?.callback ?? callback)([], {
            toolsUsed,
            ...usageSoFar(),
            stopReason: 'tool_use',
          });
          if (!inheritedArtifactGuard && artifactGuard) await artifactGuard.flush();
          return;
        }

        // Add newline separator before recursive call to ensure proper markdown rendering
        await callback(['\n\n'], { toolsUsed });

        // Recursively call complete to get the final response with tool results.
        // Carry this turn's tokens forward so the terminal recursive call
        // emits the full multi-turn billable total to cb.
        await this.complete(
          modelName,
          messages,
          {
            ...options,
            _internal: {
              ...options._internal,
              toolCallCount: toolCallCount + 1,
              accumInputTokens: accumInputTokens + turnInputTokens,
              accumOutputTokens: accumOutputTokens + turnOutputTokens,
              accumCacheReadTokens: accumCacheReadTokens + turnCacheReadTokens,
              accumTurnUsage: usageSoFar().turnUsage,
              accumReasoningTokens: addReasoningTokens(accumReasoningTokens, turnReasoningTokens),
              liveToolUseIds: [...liveToolUseIds, ...toolCalls.map(tc => tc.id)],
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
        this.logger.debug('[Gemini] Gemini executeTools=false, passing tool calls to callback');
        await callback([null], { ...usageSoFar(), toolsUsed });
      }
    }
  }

  private formatMessagesIntoGeminiContent(messages: IMessage[], liveToolUseIds: Set<string>): any[] {
    const toolUseIdToName = new Map<string, string>();
    void toolUseIdToName;
    // Populated below when a tool_use message's FIRST call has no thought_signature - Gemini
    // requires one on the first call of a parallel batch, and a caller-side check (whichever
    // model fetchAndProcessPreviousMessages was called with) cannot see a LATER cross-provider
    // fallback hop onto Gemini (utils.ts's disableToolReplay is fixed before the fallback loop
    // runs). Checking here instead means the guard travels with this backend regardless of why
    // the messages ended up here - live turn, direct call, or a fallback hop mid-outage - and the
    // paired tool_result below is dropped too, so functionCall/functionResponse counts stay equal.
    const droppedToolUseIds = new Set<string>();

    return messages
      .map(message => {
        // Map roles to Gemini-compatible roles
        const mapRole = (role: string) => {
          switch (role) {
            case 'assistant':
              return 'model';
            case 'user':
              return 'user';
            case 'tool':
              return 'user'; // Tool results are treated as user messages in Gemini
            default:
              return 'user'; // Default fallback
          }
        };

        if (typeof message.content === 'string') {
          if (!message.content.trim()) return null;
          return {
            role: mapRole(message.role),
            parts: [{ text: message.content }],
          };
        }

        // Checked before the bare-text branch below: utils.ts's replayed-history reconstruction
        // (fetchAndProcessPreviousMessages Priority 2) puts a leading `{type:'text'}` block ahead
        // of the `tool_use` blocks in the SAME content array when the turn had both a text reply
        // and tool calls. Gating on content[0].type alone took the text-only branch and silently
        // dropped every tool_use block whenever text came first - so a replayed Gemini turn with a
        // reply and a tool call would reach the model with the tool call missing.
        const hasToolUse = Array.isArray(message.content) && message.content.some(item => item.type === 'tool_use');

        if (!hasToolUse && message.content?.[0].type === 'text') {
          const text = (message.content[0] as MessageContentText).text;
          if (!text.trim()) return null;
          return {
            role: mapRole(message.role),
            parts: [{ text }],
          };
        }

        if (!hasToolUse && message.content?.[0].type === 'image') {
          return {
            role: mapRole(message.role),
            parts: [
              {
                inlineData: {
                  mimeType: (message.content?.[0] as MessageContentInlineImage).source.media_type,
                  data: (message.content?.[0] as MessageContentInlineImage).source.data,
                },
              },
            ],
          };
        }

        // normalizeMultimodalMessages canonicalizes every dialect's image (including an
        // Anthropic url-source one, which used to hit the branch above and loudly error)
        // to `image_url`, so this backend needs its own reader or that turn silently
        // vanishes below (content[0].type matching no branch -> `return null`).
        if (!hasToolUse && message.content?.[0].type === 'image_url') {
          const imageUrl = (message.content[0] as MessageContentImageUrl).image_url.url;
          const dataUrlMatch = /^data:([^;,]+)(?:;[^,]*)?;base64,(.+)$/s.exec(imageUrl);
          if (dataUrlMatch) {
            return {
              role: mapRole(message.role),
              parts: [{ inlineData: { mimeType: dataUrlMatch[1], data: dataUrlMatch[2] } }],
            };
          }
          if (/^https?:\/\//i.test(imageUrl)) {
            return {
              role: mapRole(message.role),
              parts: [{ fileData: { fileUri: imageUrl } }],
            };
          }
          return null;
        }

        if (hasToolUse) {
          // CRITICAL: Handle multiple tool_use items in one message (parallel function calls)
          // Per Gemini API docs: only the FIRST part gets thought_signature in parallel calls
          const toolUseBlocks = message.content.filter(
            (item): item is MessageContentToolUse => item.type === 'tool_use'
          );
          const textParts = message.content
            .filter((item): item is MessageContentText => item.type === 'text')
            .map(item => ({ text: item.text }));

          // A replayed history turn (utils.ts Priority 2) never persists thought_signature, so its
          // reconstructed tool_use blocks always lack one. Rather than send a request Gemini 3 is
          // documented to reject, drop the whole call set here (functionCall AND, below, its
          // paired functionResponse) and fall back to whatever text survives - the same
          // degradation utils.ts already does for a Gemini-primary turn, now enforced regardless
          // of which model the history was originally fetched for. Scoped to the gemini-3 family:
          // that is the one this repo has observed actually rejects a missing signature (see the
          // pre-existing warn below this branch), so a 2.x/1.x model isn't degraded for no reason.
          //
          // This formatter runs on every recursive round of a live tool-calling turn too, and a
          // live round's own just-minted tool_use block can ALSO lack a thought_signature (see the
          // warn a few lines up) - that is a different, already-handled failure mode (Gemini
          // rejects the request with a visible error the existing fallback/retry net catches), not
          // the guaranteed-missing-signature case a replay produces. liveToolUseIds excludes the
          // former so the guard cannot silently swallow a block this same completion chain just
          // generated.
          const isReplayed = !toolUseBlocks.some(t => liveToolUseIds.has(t.id));
          if (isReplayed && isGemini3Or4(this.currentModel) && !toolUseBlocks[0]?.thought_signature) {
            this.logger.warn(
              '[Gemini] Dropping replayed tool_use block(s) with no thought_signature on the first call:',
              { names: toolUseBlocks.map(t => t.name), messageRole: message.role }
            );
            toolUseBlocks.forEach(t => droppedToolUseIds.add(t.id));
            if (textParts.length === 0) return null;
            return { role: mapRole(message.role), parts: textParts };
          }

          const parts: any[] = [...textParts];
          parts.push(
            ...toolUseBlocks.map((toolUse, index) => {
              toolUseIdToName.set(toolUse.id, toolUse.name);

              const part: any = {
                functionCall: {
                  name: toolUse.name,
                  args: toolUse.input,
                },
              };

              // Only first tool call gets thought_signature (Gemini 3 requirement for parallel calls).
              // Assigned only when present rather than unconditionally - an explicit `undefined`
              // value serializes away via JSON.stringify same as an absent key, but there is no
              // need to rely on that when the SDK sees the raw object first.
              if (index === 0) {
                if (toolUse.thought_signature) {
                  part.thoughtSignature = toolUse.thought_signature; // camelCase for some versions
                  part.thought_signature = toolUse.thought_signature; // snake_case for other versions
                  this.logger.debug('[Gemini] Including thought_signature in request (both formats):', {
                    name: toolUse.name,
                    id: toolUse.id,
                    position: 'first',
                  });
                } else {
                  this.logger.warn('[Gemini] Missing thought_signature for first function call:', {
                    name: toolUse.name,
                    id: toolUse.id,
                  });
                }
              }

              return part;
            })
          );

          return {
            role: mapRole(message.role),
            parts,
          };
        }

        if (message.content?.[0].type === 'tool_result') {
          // A replayed turn (utils.ts Priority 2) bundles N tool_result blocks into ONE
          // message when the turn made parallel calls - map every block, not just the
          // first, or Gemini rejects the request for a functionResponse/functionCall
          // count mismatch (mirrors the same fix on the tool_use side above). Results whose
          // tool_use_id was dropped above (no thought_signature) are dropped here too, or an
          // orphaned functionResponse would recreate the same count mismatch from the other side.
          const parts = (message.content as MessageContentObject[])
            .filter((item): item is MessageContentToolResult => item.type === 'tool_result')
            .filter(toolResult => !droppedToolUseIds.has(toolResult.tool_use_id))
            .map(toolResult => ({
              functionResponse: {
                name: toolUseIdToName.get(toolResult.tool_use_id) ?? toolResult.tool_use_id,
                response: {
                  result: toolResult.content,
                },
              },
            }));
          if (parts.length === 0) return null;
          return {
            role: mapRole(message.role),
            parts,
          };
        }

        return null;
      })
      .filter(part => !!part) as Content[];
  }

  private formatResponseParts(parts: Part[]): IMessage[] {
    return [
      {
        role: 'assistant',
        content: parts
          .map(part => {
            if (part.text) {
              return {
                type: 'text' as const,
                text: part.text,
              } as MessageContentText;
            }
            if (part.fileData) {
              return {
                type: 'image_url' as const,
                image_url: {
                  url: part.fileData.fileUri,
                },
              } as MessageContentImageUrl;
            }
            if (part.functionResponse) {
              return {
                type: 'tool_result' as const,
                tool_use_id: part.functionResponse.name,
                content: JSON.stringify(part.functionResponse.response),
              } as MessageContentToolResult;
            }
            return null;
          })
          .filter(message => !!message),
      },
    ];
  }

  /**
   * Strip JSON Schema fields that Gemini's API doesn't support
   * (e.g., exclusiveMinimum, exclusiveMaximum, additionalProperties on nested objects).
   */
  private sanitizeProperties(properties: Record<string, unknown>): Record<string, unknown> {
    const unsupportedFields = [
      'exclusiveMinimum',
      'exclusiveMaximum',
      'minLength',
      'maxLength',
      'pattern',
      'minItems',
      'maxItems',
      'uniqueItems',
      'additionalProperties',
      'default',
      '$schema',
    ];

    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(properties)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const prop = { ...(value as Record<string, unknown>) };
        for (const field of unsupportedFields) {
          delete prop[field];
        }
        // Recurse into nested properties
        if (prop.properties && typeof prop.properties === 'object') {
          prop.properties = this.sanitizeProperties(prop.properties as Record<string, unknown>);
        }
        if (prop.items && typeof prop.items === 'object') {
          const items = { ...(prop.items as Record<string, unknown>) };
          for (const field of unsupportedFields) {
            delete items[field];
          }
          if (items.properties && typeof items.properties === 'object') {
            items.properties = this.sanitizeProperties(items.properties as Record<string, unknown>);
          }
          prop.items = items;
        }
        sanitized[key] = prop;
      } else {
        sanitized[key] = value;
      }
    }
    return sanitized;
  }

  private getGenerationConfig(
    model: ModelInfo,
    options: Partial<ICompletionOptions>
  ): Pick<GenerateContentConfig, 'temperature' | 'maxOutputTokens' | 'thinkingConfig'> {
    const config = this.getUncappedGenerationConfig(model, options);
    // The thinking reserve sits on top of the caller's cap; a billing ceiling bounds the sum.
    const ceiling = options.outputTokenCeiling;
    return ceiling !== undefined && (config.maxOutputTokens ?? Infinity) > ceiling
      ? { ...config, maxOutputTokens: ceiling }
      : config;
  }

  private getUncappedGenerationConfig(
    model: ModelInfo,
    options: Partial<ICompletionOptions>
  ): Pick<GenerateContentConfig, 'temperature' | 'maxOutputTokens' | 'thinkingConfig'> {
    const callerCap = options.maxTokens ?? 8192;
    if (!model.can_think) {
      return {
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        maxOutputTokens: callerCap,
      };
    }
    // Temperature stays at Google's default 1.0; Gemini 3 loops or degrades below it.
    const { maxOutputTokens, callerCapBinds } = geminiThinkingOutputCap(model, callerCap);
    if (!callerCapBinds) return { maxOutputTokens };
    // Bound thinking only when the caller's cap binds; otherwise keep Google's default.
    // Only 3.x and 4.x take thinkingLevel; the -latest aliases track Google's newest 3.x Flash / Flash-Lite.
    // Other ids get the cap alone.
    return isGemini3Or4(model.id) || /^gemini-flash(-lite)?-latest$/.test(model.id)
      ? { maxOutputTokens, thinkingConfig: { thinkingLevel: 'LOW' as ThinkingLevel } }
      : { maxOutputTokens };
  }

  pushToolMessages(
    messages: IMessage[],
    tool: { name: string; id: string; parameters: string },
    result: string,
    _thinkingBlocks?: unknown[]
  ) {
    messages.push({
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: tool.id,
          name: tool.name,
          input: JSON.parse(tool.parameters || '{}'),
        },
      ],
    } as IMessage);

    messages.push({
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          tool_use_id: tool.id,
          content: result,
        },
      ],
    } as IMessage);
  }
}
