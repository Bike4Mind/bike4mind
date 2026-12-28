import { z } from 'zod';
import { BEDROCK_ANTHROPIC_PREFIX } from './claudeModelId';
import { offPeakMultiplierAt, type OffPeakPricing } from './offPeakPricing';
// Type-only: ModelCatalogTypes imports ModelBackend from this module, so a value
// import here would close a runtime cycle. These two are erased at compile time.
import type { AdapterFamily, ModelDispatchProfile } from './types/entities/ModelCatalogTypes';
import type { IUsageEventRates, UsagePriceSource } from './types/entities/UsageEventTypes';
import type { ImageModelCapabilities } from './utils/imageCapabilities';

/**
 * Model backends
 */
export enum ModelBackend {
  OpenAI = 'openai',
  Bedrock = 'bedrock',
  Anthropic = 'anthropic',
  Gemini = 'gemini',
  Ollama = 'ollama',
  // A user's own vLLM, llama-server or LM Studio, built client-side; the server never dispatches it.
  OpenAICompatible = 'openai-compatible',
  BFL = 'bfl',
  XAI = 'xai',
  // Moonshot AI's Kimi models, served from their OpenAI-compatible endpoint.
  // Distinct from Bedrock-served Kimi (moonshotai.kimi-*), which routes through
  // ModelBackend.Bedrock on the same vendor.
  Kimi = 'kimi',
  // DeepSeek's own OpenAI-compatible endpoint. Distinct from the Bedrock-served
  // DeepSeek rows (deepseek.*), which route through ModelBackend.Bedrock, and
  // from the Ollama alias for a locally pulled deepseek-r1.
  DeepSeek = 'deepseek',
  // SubQ's OpenAI-compatible endpoint (api.subq.ai), serving the SubQ Savant chat models. SubQ's
  // decision models (Snap) live in the Decisions API catalog, not here.
  SubQ = 'subq',
  VoyageAI = 'voyageai',
  AWS = 'aws',
  // Self-hosted Stable-Diffusion image backend (A1111-compatible REST API),
  // gated by IMAGE_GEN_BASE_URL. Mirrors Ollama's local-text role for images.
  LocalImage = 'local-image',
}

/**
 * Image Models
 */
export enum ImageModels {
  GPT_IMAGE_1 = 'gpt-image-1',
  GPT_IMAGE_1_5 = 'gpt-image-1.5',
  GPT_IMAGE_1_MINI = 'gpt-image-1-mini',
  GPT_IMAGE_2 = 'gpt-image-2',
  GPT_IMAGE_2_5_SUNBURST = 'gpt-image-2.5-sunburst',
  GPT_IMAGE_2_5_FLARE = 'gpt-image-2.5-flare',
  DALL_E_2 = 'dall-e-2',
  FLUX_PRO = 'flux-pro',
  FLUX_PRO_1_1 = 'flux-pro-1.1',
  FLUX_PRO_ULTRA = 'flux-pro-1.1-ultra',
  FLUX_PRO_FILL = 'flux-pro-1.0-fill',
  FLUX_KONTEXT_PRO = 'flux-kontext-pro',
  FLUX_KONTEXT_MAX = 'flux-kontext-max',
  FLUX_2_MAX = 'flux-2-max',
  FLUX_2_PRO = 'flux-2-pro',
  FLUX_2_PRO_PREVIEW = 'flux-2-pro-preview',
  FLUX_2_FLEX = 'flux-2-flex',
  FLUX_2_KLEIN_9B = 'flux-2-klein-9b',
  FLUX_2_KLEIN_9B_PREVIEW = 'flux-2-klein-9b-preview',
  FLUX_2_KLEIN_4B = 'flux-2-klein-4b',
  FLUX_3_IMAGE = 'flux-3-image',
  FLUX_3_IMAGE_KLEIN = 'flux-3-image-klein',
  GROK_IMAGINE_IMAGE_QUALITY = 'grok-imagine-image-quality',
  GEMINI_2_5_FLASH_IMAGE = 'gemini-2.5-flash-image',
  GEMINI_3_PRO_IMAGE_PREVIEW = 'gemini-3-pro-image-preview',
  GEMINI_3_1_FLASH_IMAGE = 'gemini-3.1-flash-image', // Nano Banana 2
  GEMINI_3_PRO_IMAGE = 'gemini-3-pro-image', // Nano Banana Pro
}
export const IMAGE_MODELS = Object.values(ImageModels);
export const supportedImageModels = z.enum(ImageModels);
export type ImageModelName = z.infer<typeof supportedImageModels>;

/**
 * Image size constraints and options
 */
export const IMAGE_SIZE_CONSTRAINTS = {
  BFL: {
    minWidth: 256,
    maxWidth: 1440,
    minHeight: 256,
    maxHeight: 1440,
    stepSize: 32,
    defaultSize: '1280x960',
    sizes: [
      '1280x960', // Default - higher quality 4:3
      '1024x768', // Standard 4:3
      '800x600', // Smaller 4:3
      '1280x720', // HD 16:9
      '1024x576', // Smaller 16:9
      '1440x810', // Larger 16:9
      '1024x1024', // Large square
      '768x768', // Medium square
      '512x512', // Small square
      '960x1280', // Large portrait
      '768x1024', // Standard portrait
      '600x800', // Small portrait
    ] as const,
  },
  GPT_IMAGE_1: {
    sizes: ['1024x1024', '1024x1536', '1536x1024'] as const,
    defaultSize: '1024x1024',
  },
  GPT_IMAGE_2: {
    /** Popular preset sizes shown in the UI. The API accepts any resolution meeting the constraints. */
    sizes: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '3840x2160', '2160x3840'] as const,
    defaultSize: '1024x1024',
    /**
     * Accepted by the API, and what generate sends when no size is asked for, but it is not a
     * resolution - so it is deliberately out of `sizes`, the preset list the size picker renders.
     * The one spelling: schemas/openai.ts and utils/imageSizes.ts both read it from here.
     */
    autoSize: 'auto',
    /** Constraints for custom/flexible sizes */
    constraints: {
      maxEdge: 3840,
      minTotalPixels: 655_360,
      maxTotalPixels: 8_294_400,
      edgeMultiple: 16,
      maxAspectRatio: 3,
    },
  },
  /** Also the only sizes the variation endpoint accepts - variations are dall-e-2 only. */
  DALL_E_2: {
    sizes: ['256x256', '512x512', '1024x1024'] as const,
    defaultSize: '1024x1024',
  },
  /**
   * dall-e-3 is no longer in ImageModels, but the generate path still accepts its sizes
   * for callers holding a persisted one. Reached by LEGACY_DALL_E_3_MODEL_ID rather than an
   * enum member; isSupportedImageSize measures each dall-e tier against its own list.
   */
  DALL_E_3: {
    sizes: ['1024x1024', '1792x1024', '1024x1792'] as const,
    defaultSize: '1024x1024',
  },
} as const;

/**
 * dall-e-3's model id. Deliberately not an ImageModels member - the model is not selectable
 * and must not appear in IMAGE_MODELS - but still named here so isSupportedImageSize can
 * measure a persisted dall-e-3 size against DALL_E_3.sizes instead of a wider union.
 */
export const LEGACY_DALL_E_3_MODEL_ID = 'dall-e-3';

export type GPTImage1Size = (typeof IMAGE_SIZE_CONSTRAINTS.GPT_IMAGE_1.sizes)[number];
export type GPTImage2Size = (typeof IMAGE_SIZE_CONSTRAINTS.GPT_IMAGE_2.sizes)[number] | `${number}x${number}`;
export type BFLSize = `${number}x${number}`;

export type ImageSize = GPTImage1Size | GPTImage2Size | BFLSize;

/**
 * Chat Models
 *
 * https://platform.openai.com/docs/models/continuous-model-upgrades
 */
export enum ChatModels {
  GPT4_1 = 'gpt-4.1-2025-04-14',
  GPT4_1_MINI = 'gpt-4.1-mini-2025-04-14',
  GPT4_1_NANO = 'gpt-4.1-nano-2025-04-14',
  O1 = 'o1-2024-12-17',
  O3 = 'o3-2025-04-16',
  GPT4o = 'gpt-4o',
  GPT4o_MINI = 'gpt-4o-mini',
  O1_PREVIEW = 'o1-preview-2024-09-12',
  O1_MINI = 'o1-mini-2024-09-12',
  O3_MINI = 'o3-mini-2025-01-31',
  O4_MINI = 'o4-mini-2025-04-16',
  GPT4_5_PREVIEW = 'gpt-4.5-preview-2025-02-27',
  GPT4_TURBO = 'gpt-4-turbo',
  GPT4 = 'gpt-4',

  // GPT-5 family
  GPT5 = 'gpt-5',
  GPT5_2025_08_07 = 'gpt-5-2025-08-07',
  GPT5_MINI = 'gpt-5-mini',
  GPT5_NANO = 'gpt-5-nano',
  GPT5_CHAT_LATEST = 'gpt-5-chat-latest',

  //GPT 5.1
  GPT5_1 = 'gpt-5.1',
  GPT5_1_CHAT_LATEST = 'gpt-5.1-chat-latest',

  // GPT 5.2
  GPT5_2 = 'gpt-5.2',
  GPT5_2_CHAT_LATEST = 'gpt-5.2-chat-latest',

  // GPT 5.4
  GPT5_4 = 'gpt-5.4',
  GPT5_4_MINI = 'gpt-5.4-mini',
  GPT5_4_MINI_2026_03_17 = 'gpt-5.4-mini-2026-03-17',
  GPT5_4_NANO = 'gpt-5.4-nano',

  // GPT 5.5
  GPT5_5 = 'gpt-5.5',

  // GPT 5.6 (Sol / Luna / Terra) - reasoning flagships; fixed temperature, and
  // function tools must go through /v1/responses (see RESPONSES_API_TOOL_MODELS).
  GPT5_6_SOL = 'gpt-5.6-sol',
  GPT5_6_LUNA = 'gpt-5.6-luna',
  GPT5_6_TERRA = 'gpt-5.6-terra',

  // GPT 6 (Astra / Sol / Terra / Luna): the same request surface as 5.6.
  GPT6_2_ASTRA = 'gpt-6.2-astra',
  GPT6_2_SOL = 'gpt-6.2-sol',
  GPT6_1_TERRA = 'gpt-6.1-terra',
  GPT6_LUNA = 'gpt-6-luna',

  LLAMA3_INSTRUCT_8B_V1 = 'meta.llama3-8b-instruct-v1:0',
  LLAMA3_INSTRUCT_70B_V1 = 'meta.llama3-70b-instruct-v1:0',

  // Llama 4 models on Bedrock
  LLAMA4_MAVERICK_17B_INSTRUCT_BEDROCK = 'us.meta.llama4-maverick-17b-instruct-v1:0',
  LLAMA4_SCOUT_17B_INSTRUCT_BEDROCK = 'us.meta.llama4-scout-17b-instruct-v1:0',

  // Local Ollama models
  LLAMA3_LOCAL = 'llama3.3',
  DEEPSEEK_R1 = 'deepseek-r1:latest',
  TINYLLAMA = 'tinyllama',
  // End Local Ollama models

  // Bedrock hosted DeepSeek models
  DEEPSEEK_R1_BEDROCK = 'us.deepseek.r1-v1:0',
  DEEPSEEK_V3_1 = 'deepseek.v3-v1:0',

  // Served by the generic Converse backend (llm-adapters bedrockBackend/converse.ts).
  NOVA_PRO_BEDROCK = 'us.amazon.nova-pro-v1:0',

  TITAN_TEXT_G1_LITE = 'amazon.titan-text-lite-v1',
  TITAN_TEXT_G1_EXPRESS = 'amazon.titan-text-express-v1',
  // Bedrock hosted Anthropic models
  CLAUDE_3_HAIKU_BEDROCK = 'anthropic.claude-3-haiku-20240307-v1:0',
  CLAUDE_3_5_HAIKU_BEDROCK = 'us.anthropic.claude-3-5-haiku-20241022-v1:0',
  CLAUDE_3_5_SONNET_BEDROCK = 'anthropic.claude-3-5-sonnet-20240620-v1:0',

  // Claude 4 series on Bedrock
  CLAUDE_4_OPUS_BEDROCK = 'us.anthropic.claude-opus-4-20250514-v1:0',
  CLAUDE_4_1_OPUS_BEDROCK = 'us.anthropic.claude-opus-4-1-20250805-v1:0',
  CLAUDE_4_SONNET_BEDROCK = 'us.anthropic.claude-sonnet-4-20250514-v1:0',
  CLAUDE_3_5_SONNET_V2_BEDROCK = 'us.anthropic.claude-3-5-sonnet-20241022-v2:0',
  CLAUDE_3_7_SONNET_BEDROCK = 'us.anthropic.claude-3-7-sonnet-20250219-v1:0',
  CLAUDE_4_5_SONNET_BEDROCK = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  CLAUDE_4_5_HAIKU_BEDROCK = 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  CLAUDE_4_5_OPUS_BEDROCK = 'global.anthropic.claude-opus-4-5-20251101-v1:0',
  CLAUDE_4_6_SONNET_BEDROCK = 'global.anthropic.claude-sonnet-4-6',
  CLAUDE_5_SONNET_BEDROCK = 'global.anthropic.claude-sonnet-5',
  CLAUDE_5_5_SONNET_BEDROCK = 'global.anthropic.claude-sonnet-5-5',
  CLAUDE_4_6_OPUS_BEDROCK = 'global.anthropic.claude-opus-4-6-v1',
  CLAUDE_4_7_OPUS_BEDROCK = 'global.anthropic.claude-opus-4-7',
  CLAUDE_4_8_OPUS_BEDROCK = 'global.anthropic.claude-opus-4-8',
  CLAUDE_FABLE_5_BEDROCK = 'global.anthropic.claude-fable-5',
  CLAUDE_FABLE_5_1_BEDROCK = 'global.anthropic.claude-fable-5-1',
  CLAUDE_5_OPUS_BEDROCK = 'global.anthropic.claude-opus-5',
  CLAUDE_5_5_OPUS_BEDROCK = 'global.anthropic.claude-opus-5-5',
  CLAUDE_5_5_HAIKU_BEDROCK = 'global.anthropic.claude-haiku-5-5',

  // Anthropic hosted Anthropic models
  CLAUDE_3_OPUS = 'claude-3-opus-20240229',
  CLAUDE_3_5_HAIKU_ANTHROPIC = 'claude-3-5-haiku-20241022',
  CLAUDE_3_5_SONNET_ANTHROPIC = 'claude-3-5-sonnet-20241022',
  CLAUDE_3_7_SONNET_ANTHROPIC = 'claude-3-7-sonnet-20250219',
  CLAUDE_4_OPUS = 'claude-opus-4-20250514',
  CLAUDE_4_1_OPUS = 'claude-opus-4-1-20250805',
  CLAUDE_4_SONNET = 'claude-sonnet-4-20250514',
  CLAUDE_4_5_SONNET = 'claude-sonnet-4-5-20250929',
  CLAUDE_4_5_HAIKU = 'claude-haiku-4-5-20251001',
  CLAUDE_4_5_OPUS = 'claude-opus-4-5-20251101',
  CLAUDE_4_6_SONNET = 'claude-sonnet-4-6',
  CLAUDE_5_SONNET = 'claude-sonnet-5',
  CLAUDE_5_5_SONNET = 'claude-sonnet-5-5',
  CLAUDE_4_6_OPUS = 'claude-opus-4-6',
  CLAUDE_4_7_OPUS = 'claude-opus-4-7',
  CLAUDE_4_8_OPUS = 'claude-opus-4-8',
  CLAUDE_FABLE_5 = 'claude-fable-5',
  CLAUDE_FABLE_5_1 = 'claude-fable-5-1',
  CLAUDE_FABLE_5_2 = 'claude-fable-5-2',
  CLAUDE_5_OPUS = 'claude-opus-5',
  CLAUDE_5_5_OPUS = 'claude-opus-5-5',
  CLAUDE_5_5_HAIKU = 'claude-haiku-5-5',

  JURASSIC2_ULTRA = 'ai21.j2-ultra-v1',
  JURASSIC2_MID = 'ai21.j2-mid-v1',

  // GEMINI
  // Gemini 4
  GEMINI_4_NEON = 'gemini-4-neon',
  GEMINI_4_HYDROGEN = 'gemini-4-hydrogen',
  GEMINI_4_CARBON = 'gemini-4-carbon',
  GEMINI_4_ARGON = 'gemini-4-argon',

  // Gemini 3.8
  GEMINI_3_8_FLASH = 'gemini-3.8-flash',

  // Gemini 3.5
  GEMINI_3_5_FLASH = 'gemini-3.5-flash',
  GEMINI_3_5_FLASH_LITE = 'gemini-3.5-flash-lite',

  // Gemini 3.1
  GEMINI_3_1_PRO_PREVIEW = 'gemini-3.1-pro-preview',
  GEMINI_3_1_FLASH_LITE = 'gemini-3.1-flash-lite',

  // Gemini 3
  GEMINI_3_FLASH_PREVIEW = 'gemini-3-flash-preview',

  // Gemini Legacy/Experimental/Deprecated Models
  GEMINI_3_PRO_PREVIEW = 'gemini-3-pro-preview',
  GEMINI_2_5_PRO = 'gemini-2.5-pro',
  GEMINI_2_5_FLASH = 'gemini-2.5-flash',
  GEMINI_2_5_FLASH_LITE = 'gemini-2.5-flash-lite',
  GEMINI_2_5_FLASH_PREVIEW = 'gemini-2.5-flash-preview-09-25',
  GEMINI_2_5_PRO_PREVIEW = 'gemini-2.5-pro-preview-05-06',
  GEMINI_2_0_FLASH_EXP = 'gemini-2.0-flash-exp',
  GEMINI_1_5_FLASH = 'gemini-1.5-flash',
  GEMINI_1_5_FLASH_8B = 'gemini-1.5-flash-8b',
  GEMINI_1_5_PRO = 'gemini-1.5-pro',
  GROK_1 = 'grok-1',

  // xAI Models
  GROK_3 = 'grok-3',
  GROK_3_FAST = 'grok-3-fast',
  GROK_3_MINI = 'grok-3-mini',
  GROK_3_MINI_FAST = 'grok-3-mini-fast',
  GROK_2 = 'grok-2-1212',
  GROK_2_VISION = 'grok-2-vision-1212',
  GROK_4 = 'grok-4-0709',
  GROK_4_5 = 'grok-4.5',
  GROK_4_7 = 'grok-4.7',
  GROK_BETA = 'grok-beta',
  GROK_VISION_BETA = 'grok-vision-beta',

  // Moonshot AI (Kimi) models, direct from api.moonshot.ai. Ids are unversioned
  // and unhyphenated-date, matching what GET /v1/models returns verbatim.
  KIMI_K3 = 'kimi-k3',
  KIMI_K3_1_PRO = 'kimi-k3.1-pro',
  KIMI_K2_7_CODE = 'kimi-k2.7-code',
  KIMI_K2_7_CODE_HIGHSPEED = 'kimi-k2.7-code-highspeed',
  KIMI_K2_6 = 'kimi-k2.6',
  KIMI_K2_5 = 'kimi-k2.5',

  // Bedrock-served Kimi. Same vendor, different backend, different limits (256K
  // context but only 16K output against Moonshot's 262K), so these never share a
  // catalog or price row with the direct ids above.
  //
  // The prefixes genuinely disagree and this is NOT a typo: AWS publishes k2.5 as
  // `moonshotai.` on both endpoints but k2-thinking as `moonshot.` on
  // bedrock-runtime and `moonshotai.` on bedrock-mantle. These are the
  // bedrock-runtime spellings, which is the endpoint InvokeModel uses.
  // @see https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-moonshot-ai-kimi-k2-5.html
  // @see https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-moonshot-ai-kimi-k2-thinking.html
  KIMI_K2_5_BEDROCK = 'moonshotai.kimi-k2.5',
  KIMI_K2_THINKING_BEDROCK = 'moonshot.kimi-k2-thinking',

  // DeepSeek direct from api.deepseek.com, the only two ids it still serves.
  // Neither collides with the Bedrock-served DEEPSEEK_R1_BEDROCK / DEEPSEEK_V3_1
  // above or the Ollama DEEPSEEK_R1: those are other people's copies on other
  // backends, with their own limits and their own prices.
  //
  // The vendor's legacy aliases deepseek-v4-flash and deepseek-v4-flash-vision-exp
  // route to deepseek-flash and are deliberately not separate members.
  DEEPSEEK_FLASH = 'deepseek-flash',
  DEEPSEEK_V4_PRO = 'deepseek-v4-pro',

  // SubQ Savant, direct from api.subq.ai. The floating subq-savant-latest alias is deliberately not
  // a member: the picker shows pinned versions only, so a user's choice cannot move under them.
  SUBQ_SAVANT_1_4 = 'subq-savant-1.4',
  SUBQ_SAVANT_1_5 = 'subq-savant-1.5',
}
// Dated snapshots are excluded until they have a catalog row: the adapter tables hold no entry for
// them, so getAvailableModels returns no ModelInfo (pricing, limits) for them unless a catalog row adds one.
export const supportedChatModels = z.enum(ChatModels).exclude(['GPT5_4_MINI_2026_03_17', 'GPT5_2025_08_07']);
export type ChatModelName = z.infer<typeof supportedChatModels>;
export const CHAT_MODELS: string[] = [...supportedChatModels.options];

/**
 * Every `ChatModels` Gemini entry is named `gemini...` (see the GEMINI block above) - a prefix
 * check tracks that naming convention automatically as new Gemini models are added, unlike an
 * explicit id list that would need updating in lockstep and could silently miss one.
 */
export const isGeminiModelId = (model: string): boolean => model.startsWith('gemini');

const CLAUDE_ID_PREFIX = new RegExp(`^${BEDROCK_ANTHROPIC_PREFIX}claude-`);

/** Claude ids, direct (`claude-...`) or on Bedrock (`anthropic.claude-...`, optionally region-prefixed). */
export const isClaudeModelId = (model: string): boolean => CLAUDE_ID_PREFIX.test(model);

/**
 * Models that support OpenAI's `reasoning_effort` request parameter.
 * o1-preview and o1-mini do NOT support reasoning_effort.
 *
 * OpenAI only. Anthropic's effort control is a different wire field on a different
 * API - see `ANTHROPIC_OUTPUT_CONFIG_EFFORT_MODELS` below, which explains why a Claude
 * id added here would silently contradict `NO_TEMPERATURE_MODELS`.
 */
export const REASONING_SUPPORTED_MODELS: ReadonlySet<string> = new Set([
  ChatModels.O1,
  ChatModels.O3_MINI,
  ChatModels.O3,
  ChatModels.O4_MINI,
  ChatModels.GPT5,
  ChatModels.GPT5_2025_08_07,
  ChatModels.GPT5_MINI,
  ChatModels.GPT5_NANO,
  ChatModels.GPT5_1,
  ChatModels.GPT5_2,
  ChatModels.GPT5_4,
  ChatModels.GPT5_4_MINI,
  ChatModels.GPT5_4_MINI_2026_03_17,
  ChatModels.GPT5_4_NANO,
  ChatModels.GPT5_6_SOL,
  ChatModels.GPT5_6_LUNA,
  ChatModels.GPT5_6_TERRA,
  ChatModels.GPT6_2_ASTRA,
  ChatModels.GPT6_2_SOL,
  ChatModels.GPT6_1_TERRA,
  ChatModels.GPT6_LUNA,
]);

/**
 * OpenAI models whose `reasoning_effort` also takes 'xhigh'; the o-series and GPT-5/5.1 reject it.
 * Read by both the chat effort selector and the server clamp (chatReasoningEffortsFor).
 */
export const OPENAI_XHIGH_REASONING_EFFORT_MODELS: ReadonlySet<string> = new Set([
  ChatModels.GPT5_2,
  ChatModels.GPT5_2_CHAT_LATEST,
]);

/**
 * Claude models that accept Anthropic's `output_config: { effort }` control, whose
 * levels are 'low' | 'medium' | 'high' | 'xhigh' | 'max'.
 *
 * NOT `REASONING_SUPPORTED_MODELS` above, and the two must never be merged. That set
 * is OpenAI's `reasoning_effort` REQUEST PARAMETER: a different wire field, on a
 * different API, with a different vocabulary ('none'/'minimal' exist there and have
 * no Anthropic meaning; 'max' exists here and is not an OpenAI level). Confusing the
 * two is what left Claude effort unwired in the first place.
 *
 * Adding a Claude id to `REASONING_SUPPORTED_MODELS` instead of here would be actively
 * wrong, not merely imprecise: `FIXED_TEMPERATURE_MODELS` is built by spreading that
 * set, so the id would be marked temperature=1 while also sitting in
 * `NO_TEMPERATURE_MODELS`, which is the stronger and correct claim for these models -
 * they reject temperature outright with a 400. It would also break the documented
 * invariant on `REASONING_EFFORT_INCOMPATIBLE_WITH_TOOLS_MODELS` and change what the
 * gates in `openaiBackend.ts` and `thinkingParams.ts` decide. The two sets are
 * disjoint by design; `models.effortSets.test.ts` pins that.
 *
 * Membership is exactly the adaptive-thinking surface (`thinkingStyle: 'adaptive'`),
 * which is also what the Claude half of `NO_TEMPERATURE_MODELS` lists - effort and the
 * absent sampling knobs are two halves of the same API surface.
 */
export const ANTHROPIC_OUTPUT_CONFIG_EFFORT_MODELS: ReadonlySet<string> = new Set([
  ChatModels.CLAUDE_4_7_OPUS,
  ChatModels.CLAUDE_4_7_OPUS_BEDROCK,
  ChatModels.CLAUDE_4_8_OPUS,
  ChatModels.CLAUDE_4_8_OPUS_BEDROCK,
  ChatModels.CLAUDE_5_SONNET,
  ChatModels.CLAUDE_5_SONNET_BEDROCK,
  ChatModels.CLAUDE_5_5_SONNET,
  ChatModels.CLAUDE_5_5_SONNET_BEDROCK,
  ChatModels.CLAUDE_FABLE_5,
  ChatModels.CLAUDE_FABLE_5_1,
  ChatModels.CLAUDE_FABLE_5_2,
  ChatModels.CLAUDE_FABLE_5_BEDROCK,
  ChatModels.CLAUDE_FABLE_5_1_BEDROCK,
  ChatModels.CLAUDE_5_OPUS,
  ChatModels.CLAUDE_5_OPUS_BEDROCK,
  ChatModels.CLAUDE_5_5_OPUS,
  ChatModels.CLAUDE_5_5_OPUS_BEDROCK,
  ChatModels.CLAUDE_5_5_HAIKU,
  ChatModels.CLAUDE_5_5_HAIKU_BEDROCK,
]);

/**
 * GPT-5-family reasoning models whose tool calling breaks on
 * `/v1/chat/completions` when `reasoning_effort` is also sent. OpenAI requires
 * this combination to go through `/v1/responses` instead. The failure mode
 * differs by model:
 *   - GPT-5.4 (and -mini/-nano) hard-reject with a 400:
 *       "Function tools with reasoning_effort are not supported for <model> in
 *        /v1/chat/completions. Please use /v1/responses instead."
 *   - GPT-5 / -mini / -nano / 5.1 / 5.2 return 200 but silently degrade: the
 *     model *narrates* the tool call in its text ("Calling the tool now...")
 *     instead of emitting a real `tool_calls` entry, so no tool ever executes.
 *     This surfaced as the /opti optimizer's "Draft with AI" doing nothing on
 *     GPT-5: the same request on a model with `reasoning_effort`
 *     dropped (or on Claude) fires the tool correctly.
 *
 * We drop `reasoning_effort` when tools are sent for these models so tool
 * calling continues to work on `/v1/chat/completions`. Dropping it only forgoes
 * explicit effort control - the model still reasons at its default.
 *
 * NOTE: for the base GPT-5 narrator family (`RESPONSES_API_TOOL_MODELS`), the
 * adapter now routes tool turns to `/v1/responses` instead - where reasoning +
 * tools work together, so `reasoning_effort` is kept. This drop remains as
 * defense-in-depth for the (now-unreached) chat path and covers the GPT-5.4
 * family, which is NOT routed to Responses (its drop-path already works).
 *
 * O-series reasoning models (o1/o3/o4) are intentionally excluded: they call
 * tools correctly with `reasoning_effort` on `/v1/chat/completions`.
 *
 * Invariant: every member here MUST also be in `REASONING_SUPPORTED_MODELS`.
 * The gate in `openaiBackend.ts` short-circuits when a model doesn't support
 * reasoning at all, so adding a non-reasoning model here would make the gate
 * a no-op and silently leak `reasoning_effort` to the request.
 */
export const REASONING_EFFORT_INCOMPATIBLE_WITH_TOOLS_MODELS: ReadonlySet<string> = new Set([
  ChatModels.GPT5,
  ChatModels.GPT5_2025_08_07,
  ChatModels.GPT5_MINI,
  ChatModels.GPT5_NANO,
  ChatModels.GPT5_1,
  ChatModels.GPT5_2,
  ChatModels.GPT5_4,
  ChatModels.GPT5_4_MINI,
  ChatModels.GPT5_4_MINI_2026_03_17,
  ChatModels.GPT5_4_NANO,
  // GPT-5.6 (Sol/Luna/Terra) also hard-reject tools+reasoning_effort with a 400, but
  // unlike the 5.4 family the chat-path drop does NOT rescue them (they still 400 with
  // no reasoning_effort - the model reasons by default). They route to /v1/responses
  // instead (RESPONSES_API_TOOL_MODELS); membership here is the required invariant.
  ChatModels.GPT5_6_SOL,
  ChatModels.GPT5_6_LUNA,
  ChatModels.GPT5_6_TERRA,
  ChatModels.GPT6_2_ASTRA,
  ChatModels.GPT6_2_SOL,
  ChatModels.GPT6_1_TERRA,
  ChatModels.GPT6_LUNA,
]);

/**
 * GPT-5 reasoning models that silently *narrate* tool calls on
 * `/v1/chat/completions` (return 200 with the call written as text instead of a
 * real `tool_calls` entry, so nothing executes). The adapter
 * routes these to OpenAI's `/v1/responses` API when function tools are present,
 * where reasoning + tools work together and `reasoning_effort` can be kept.
 *
 * Deliberately excludes the GPT-5.4 family: it *hard-errors* (400) on that
 * combination and is already handled by dropping `reasoning_effort` on the chat
 * path (see `REASONING_EFFORT_INCOMPATIBLE_WITH_TOOLS_MODELS`), so it stays on
 * the working chat path to keep this routing's blast radius small. Also excludes
 * `*-chat-latest` (non-reasoning) and O-series (tools work there already).
 *
 * Invariant: every member MUST also be in `REASONING_EFFORT_INCOMPATIBLE_WITH_TOOLS_MODELS`
 * so the chat path still drops `reasoning_effort` as a fallback if routing is bypassed.
 */
export const RESPONSES_API_TOOL_MODELS: ReadonlySet<string> = new Set([
  ChatModels.GPT5,
  ChatModels.GPT5_2025_08_07,
  ChatModels.GPT5_MINI,
  ChatModels.GPT5_NANO,
  ChatModels.GPT5_1,
  ChatModels.GPT5_2,
  // GPT-5.6 (Sol/Luna/Terra): tools+reasoning hard-400 on /v1/chat/completions
  // ("use /v1/responses or set reasoning_effort to 'none'"), and dropping
  // reasoning_effort does not clear it (verified against the live API). Routing
  // to /v1/responses keeps tools AND reasoning working, so unlike the 5.4 family
  // (which the chat-path drop rescues) these belong here.
  ChatModels.GPT5_6_SOL,
  ChatModels.GPT5_6_LUNA,
  ChatModels.GPT5_6_TERRA,
  ChatModels.GPT6_2_ASTRA,
  ChatModels.GPT6_2_SOL,
  ChatModels.GPT6_1_TERRA,
  ChatModels.GPT6_LUNA,
]);

/**
 * Models that only support temperature=1 (no custom temperature).
 * Includes:
 *  - All reasoning models (OpenAI requires temp=1 when reasoning is active)
 *  - chat-latest variants that enforce this constraint
 *  - GPT-5.5, which rejects custom temperature even though it does not expose
 *    reasoning controls
 *
 * Derived from `REASONING_SUPPORTED_MODELS`, which is why that set is OpenAI-only:
 * temperature=1 is the wrong claim for a Claude model, which rejects the parameter
 * outright (`NO_TEMPERATURE_MODELS`).
 */
export const FIXED_TEMPERATURE_MODELS: ReadonlySet<string> = new Set([
  ...Array.from(REASONING_SUPPORTED_MODELS),
  ChatModels.GPT5_1_CHAT_LATEST,
  ChatModels.GPT5_2_CHAT_LATEST,
  ChatModels.GPT5_5,
]);

/**
 * Models that do not accept the temperature parameter at all.
 * The API will reject requests that include temperature for these models.
 */
export const NO_TEMPERATURE_MODELS: ReadonlySet<string> = new Set([
  // Opus 4.7+, Sonnet 5+, Fable 5+, and Opus 5+ remove temperature/top_p/top_k (adaptive-thinking-only surface) - sending any returns 400
  ChatModels.CLAUDE_4_7_OPUS,
  ChatModels.CLAUDE_4_7_OPUS_BEDROCK,
  ChatModels.CLAUDE_4_8_OPUS,
  ChatModels.CLAUDE_4_8_OPUS_BEDROCK,
  ChatModels.CLAUDE_5_SONNET,
  ChatModels.CLAUDE_5_SONNET_BEDROCK,
  ChatModels.CLAUDE_5_5_SONNET,
  ChatModels.CLAUDE_5_5_SONNET_BEDROCK,
  ChatModels.CLAUDE_FABLE_5,
  ChatModels.CLAUDE_FABLE_5_1,
  ChatModels.CLAUDE_FABLE_5_2,
  ChatModels.CLAUDE_FABLE_5_BEDROCK,
  ChatModels.CLAUDE_FABLE_5_1_BEDROCK,
  ChatModels.CLAUDE_5_OPUS,
  ChatModels.CLAUDE_5_OPUS_BEDROCK,
  ChatModels.CLAUDE_5_5_OPUS,
  ChatModels.CLAUDE_5_5_OPUS_BEDROCK,
  // Haiku 5.5 (probed on Bedrock): temperature 0.2 and top_k return 400 ("deprecated"), temperature and top_p
  // cannot be sent together; omitting all three returns 200
  ChatModels.CLAUDE_5_5_HAIKU,
  ChatModels.CLAUDE_5_5_HAIKU_BEDROCK,
  // Moonshot pins temperature and top_p on every current Kimi and documents them
  // as unmodifiable: the chat API reference states only the moonshot-v1 family
  // accepts them, and the thinking guide says outright that for kimi-k2.7-code
  // and kimi-k2.6 temperature is not modifiable and should not be passed. k2.6
  // was briefly excluded here on the strength of models.dev reporting
  // `temperature: true`; the primary docs are the authority and the aggregator is
  // the outlier.
  ChatModels.KIMI_K3,
  ChatModels.KIMI_K3_1_PRO,
  ChatModels.KIMI_K2_7_CODE,
  ChatModels.KIMI_K2_7_CODE_HIGHSPEED,
  ChatModels.KIMI_K2_6,
  ChatModels.KIMI_K2_5,
  // DeepSeek reasons by default on both ids, and its docs state temperature,
  // presence_penalty and frequency_penalty are unsupported in thinking mode.
  // Unlike Kimi these are silent no-ops rather than a 400, which is the worse
  // failure: the knob moves, the answer does not. Listed here so the picker
  // stops offering it. Thinking CAN be turned off on either id, and a caller who
  // does so gets the group back - see deepseekSamplingParams, which gates on the
  // turn's resolved thinking state rather than on membership here.
  ChatModels.DEEPSEEK_FLASH,
  ChatModels.DEEPSEEK_V4_PRO,
  // SubQ Savant samples at a fixed temperature of 1, and any other value is a 400
  // (docs.subq.ai/endpoints/chat-completions-api#restricted-parameters), so it is never sent.
  ChatModels.SUBQ_SAVANT_1_4,
  ChatModels.SUBQ_SAVANT_1_5,
]);

/**
 * Seed for the catalog's `refusalFallback` flag (see resolveApiSurface): models whose safety
 * classifiers can decline a request with `stop_reason: 'refusal'` (HTTP 200, empty or partial
 * content), including false positives on benign security or life-sciences work. Anthropic's
 * guidance opts Fable 5.1+ into a refusal fallback by default, so for these the backend throws and
 * the completion loop continues on the model's Opus chain in FALLBACK_PREFERENCES
 * (`adminSettings/fallback.ts`), which each id here needs. A refusal from a model whose flag
 * resolves false is a decline and surfaces unchanged.
 */
export const REFUSAL_FALLBACK_MODELS: ReadonlySet<string> = new Set([
  ChatModels.CLAUDE_FABLE_5,
  ChatModels.CLAUDE_FABLE_5_1,
  ChatModels.CLAUDE_FABLE_5_2,
  ChatModels.CLAUDE_FABLE_5_BEDROCK,
  ChatModels.CLAUDE_FABLE_5_1_BEDROCK,
]);

/**
 * Bedrock-hosted Claude models that do NOT support prompt caching (`cache_control`).
 * Sending `cache_control` to these models triggers a Bedrock deserialization error:
 *   `tools.N.cache_control: Extra inputs are not permitted`
 *
 * AWS Bedrock added prompt caching for Claude 3.5 Haiku and Claude 3.7 Sonnet (and later);
 * the OG Claude 3 Haiku and the v1 Claude 3.5 Sonnet were not retrofitted.
 *
 * Keep this set narrow - default behavior is to apply caching when `cacheStrategy.enableCaching`
 * is true. Add a model here only when we have concrete evidence (a Bedrock validation error)
 * that it rejects `cache_control`.
 */
export const BEDROCK_NO_PROMPT_CACHING_MODELS: ReadonlySet<string> = new Set([
  ChatModels.CLAUDE_3_HAIKU_BEDROCK,
  ChatModels.CLAUDE_3_5_SONNET_BEDROCK,
]);

/**
 * Speech to Text Models
 *
 */

export enum SpeechToTextModels {
  WHISPER_1 = 'whisper-1',
  AWS_TRANSCRIBE = 'transcribe',
}

export const SPEECH_TO_TEXT_MODELS = Object.values(SpeechToTextModels);
export const supportedSpeechToTextModels = z.enum(SpeechToTextModels);
export type SpeechToTextModelName = z.infer<typeof supportedSpeechToTextModels>;

/**
 * All supported models
 */
// Deliberately not excluding the dated snapshots (unlike supportedChatModels): this is used as the
// ModelName type only, and excluding them narrows ModelName so ChatModels values stop assigning to it.
export const supportedModels = z.enum({
  ...ChatModels,
  ...ImageModels,
  ...SpeechToTextModels,
});

export type ModelName = z.infer<typeof supportedModels>;

/** Whether a model's rates came from a ModelPrice catalog row or the adapter's literal fallback. */
export type ModelPriceSource = UsagePriceSource;

/** Why a listed model is shown to a caller but not selectable by them. */
export type ModelAccessLock = { locked: true; reason: 'requires_paid_plan' | 'org_policy' };

export type ModelInfo = {
  id: ModelName;
  type: 'text' | 'image' | 'speech-to-text' | 'video';
  name: string;
  backend: ModelBackend;
  private?: boolean;
  /**
   * The length of the context window.
   * This specifies the number of tokens or characters that the model
   * considers as context for generating the response.
   */
  contextWindow: number;
  /**
   * The maximum number of tokens.
   * This defines the highest number of tokens allowed in the
   * generated response.
   */
  max_tokens: number;
  /**
   * True when `max_tokens` above was DERIVED (toModelInfo's default for a record that
   * declares no cap), not stated by the source. Absent means declared, so every ModelInfo
   * built outside toModelInfo - the adapter tables, which hardcode a real cap - is correct
   * by omission. Sizing rules must not treat a derived cap as the model's real ceiling:
   * see resolveOutputMaxTokens, where clamping an adaptive model to the derived 4096
   * starves its visible answer.
   */
  maxOutputTokensDerived?: boolean;
  can_stream?: boolean;
  /**
   * False means requests send no temperature/top_p/top_k and the model uses its default
   * sampling. Absent means they are accepted.
   */
  acceptsSamplingParams?: boolean;
  /**
   * Whether the model supports the thinking feature.
   * This allows the model to perform extended reasoning before responding.
   */
  can_think?: boolean;
  /**
   * The thinking API style for this model. Only meaningful when can_think is true.
   * - 'legacy': Uses `thinking: { type: "enabled", budget_tokens }` (Claude 3.7 through 4.6)
   * - 'adaptive': Uses `thinking: { type: "adaptive" }` + `output_config: { effort }` (Claude 4.7+)
   * Defaults to 'legacy' if unset and can_think is true.
   */
  thinkingStyle?: 'legacy' | 'adaptive';
  /**
   * Thinking cannot be switched off for this model. Derived by getAvailableModels
   * (thinkingCannotBeDisabled in @bike4mind/llm-adapters), never hand-set on a table
   * entry. Absent means thinking is switchable, or the model does not think.
   */
  thinkingAlwaysOn?: true;
  /**
   * The catalog says this model takes OpenAI's `reasoning_effort`. Set only for a
   * record whose reasoning style is 'openai-effort'; absent means "not stated" and
   * the OpenAI adapter falls back to REASONING_SUPPORTED_MODELS.
   */
  openaiReasoningEffort?: true;
  /**
   * Catalog form of REASONING_EFFORT_INCOMPATIBLE_WITH_TOOLS_MODELS: sending an effort
   * level alongside function tools 400s. Absent means "not stated", not "compatible".
   */
  effortIncompatibleWithTools?: boolean;
  pricing: Record<number, PricingInfo>;
  /**
   * Time-of-day discount on `pricing`, which then holds the peak rates. Applied by
   * resolveAppliedRates; it rides on the model, so a ModelPrice row repricing `pricing` keeps it.
   */
  offPeak?: OffPeakPricing;
  /**
   * Where `pricing` came from. 'catalog' when applyModelPriceCatalog overlaid a ModelPrice row;
   * absent means the adapter literal priced the model. Read at settlement to stamp the UsageEvent.
   */
  priceSource?: ModelPriceSource;
  /** The ModelPrice row in force when `priceSource` is 'catalog'. */
  priceRowId?: string;
  /**
   * Marks a model as deliberately costless (e.g. local Ollama), so zero-rate
   * pricing is intent, not a gap. Without this, a $0 cost for real usage
   * trips the [UNPRICED_MODEL] alarm in getTextModelCost.
   */
  freeToRun?: boolean;
  /**
   * Whether the model supports vision tasks.
   */
  supportsVision?: boolean;
  /**
   * Whether the model supports function calls and tools.
   */
  supportsTools?: boolean;
  /**
   * Whether the model accepts an image input alongside the text prompt
   * (image-to-image, image variation, or image-grounded editing).
   * False for text-to-image-only models.
   */
  supportsImageVariation: boolean;
  /**
   * Whether the model supports safety tolerance settings.
   * This is specific to BFL models.
   */
  supportsSafetyTolerance?: boolean;
  /**
   * The cutoff date for the model's training data.
   * This indicates when the model's knowledge stops.
   * Format: YYYY-MM-DD
   */
  trainingCutoff?: string;
  /**
   * Optional date when the model was released.
   * Helps the UI show the <NEW> badge for the model.
   * Format: YYYY-MM-DD
   */
  releaseDate?: string;
  /**
   * Optional date when the model is no longer available.
   * If present and today's date is on/after this date, the model should be hidden.
   * Format: YYYY-MM-DD
   */
  deprecationDate?: string;
  /** Superseded but still selectable; folded into Older models in the picker. */
  isSuperseded?: boolean;
  /**
   * Successor id for a model this adapter table is sunsetting. Rides into
   * `lifecycle.replacedBy` on the seed row, which is what feeds
   * resolveDeprecatedModelId's catalog overlay - a `deprecationDate` alone only
   * hides the model, leaving a session pinned to it to fail at dispatch.
   */
  replacedBy?: string;
  logoFile?: string;
  rank?: number;
  description?: string;
  isSlowModel?: boolean;
  /**
   * When true, the model is still listed in the picker but rendered as disabled and
   * non-selectable, and the server rejects completions to it. Use for a model that is
   * unavailable to this deployment (e.g. gated or retired upstream) but that we still
   * want users to see - so its absence is explained rather than silently hidden.
   * This is distinct from `deprecationDate`, which hides the model entirely.
   */
  disabled?: boolean;
  /** Human-readable reason surfaced in the picker (tooltip) and the server-side rejection when `disabled` is true. */
  disabledReason?: string;
  /**
   * Set only on GET /api/models `lockedModels` entries, which never appear in `models` so nothing can select one.
   * Display only: call-time createModelAdmission (services/llm/modelAdmission.ts) is the gate.
   */
  access?: ModelAccessLock;
  /**
   * Which backend constructor serves this model. Present only on models the
   * catalog resolved; getLlmByModel dispatches on it and falls back to the
   * legacy id switch when it is absent (see llm-adapters/src/index.ts).
   */
  adapterFamily?: AdapterFamily;
  /**
   * How to shape a request for this model. Present only on models the catalog
   * resolved; every request builder that reads it prefers it over its hardcoded
   * id tables, and reproduces today's behavior exactly when it is absent.
   */
  dispatchProfile?: ModelDispatchProfile;
  /**
   * The catalog's `apiSurface` flags (see ModelRecord). Present only where a catalog row states them;
   * read them through resolveApiSurface (claudeToolCapabilities.ts), which supplies the seed and default.
   */
  forcedToolChoice?: boolean;
  assistantPrefill?: boolean;
  toolSearch?: boolean;
  toolChanges?: boolean;
  deferredToolAddition?: boolean;
  refusalFallback?: boolean;
  /**
   * Size rules and supported params of an image model. Attached by GET /api/models (see
   * getImageModelCapabilities), not by the backends, so every image row derives it the same way.
   */
  image?: ImageModelCapabilities;
};

// Pricing info type. Optional cache_read / cache_write override the defaults
// (0.1x input for read, 1.25x input for write) when a provider publishes
// non-standard rates.
type PricingInfo = {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
  image_input?: number;
};

/** Anthropic-published default multipliers for prompt cache pricing. */
export const CACHE_READ_MULTIPLIER = 0.1; // 90% discount on cached tokens
export const CACHE_WRITE_MULTIPLIER = 1.25; // 25% surcharge per cached chunk
/** A write with the 1-hour TTL costs 2x base input on Anthropic and Bedrock. */
export const CACHE_WRITE_1H_MULTIPLIER = 2;

/**
 * A tier map keying 0 beside higher keys. Keys are inclusive upper bounds, so the 0 tier covers no prompt and the
 * next tier bills every non-empty one: the shape an admin gets by reading the keys as lower bounds.
 */
export const hasZeroTierBesideHigher = (keys: readonly string[]): boolean => {
  const numeric = keys.map(Number);
  return numeric.some(key => key === 0) && numeric.some(key => key > 0);
};

/** The pricing-map key whose tier covers `tokens` (the largest tier when `tokens` exceeds them all), or null when unpriced. */
export const pricingTierForTokens = (model: Pick<ModelInfo, 'pricing'>, tokens: number): number | null => {
  const thresholds = Object.keys(model.pricing)
    .map(Number)
    .sort((a, b) => a - b);
  for (const threshold of thresholds) {
    if (tokens <= threshold) return threshold;
  }
  return thresholds.length > 0 ? thresholds[thresholds.length - 1] : null;
};

/**
 * One provider request's usage, in the same disjoint convention as CompletionInfo's aggregates:
 * `inputTokens` excludes cache reads and writes. Providers pick a long-context tier per request on
 * that request's whole prompt, so a multi-request completion (tool round-trips) has to be priced
 * turn by turn - see getTurnsCost. Mirrored on CompletionInfo.turnUsage in @bike4mind/llm-adapters.
 */
export type TurnUsage = {
  inputTokens: number;
  outputTokens: number;
  /** Image tokens included in inputTokens, excluding any tokens billed as cache reads. */
  imageInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** The part of cacheCreationInputTokens written with the 1-hour TTL, billed at CACHE_WRITE_1H_MULTIPLIER. */
  cacheWrite1hInputTokens?: number;
  /** Epoch ms the request was sent. With finishedAt it prices the turn under ModelInfo.offPeak; a turn with neither bills the list rate. */
  startedAt?: number;
  /** Epoch ms the request's usage arrived. */
  finishedAt?: number;
};

/** A TurnUsage startedAt or finishedAt that prices its turn; the usage stamp keeps exactly these. */
export const isPricingInstant = (ms: unknown): ms is number => typeof ms === 'number' && Number.isFinite(ms);

/** The instants a turn is priced at: its finite startedAt and finishedAt. None prices it at the list rate. */
export const turnPricingInstants = (turn: TurnUsage): Date[] =>
  [turn.startedAt, turn.finishedAt].filter(isPricingInstant).map(ms => new Date(ms));

/** Total 1-hour cache writes across `turns`. */
export const sumOneHourCacheWrites = (turns: readonly TurnUsage[] | undefined): number =>
  (turns ?? []).reduce((sum, turn) => sum + (turn.cacheWrite1hInputTokens ?? 0), 0);

// $0 for real usage on a model not marked freeToRun means a missing or
// zero-rate pricing map: the call settles free (stochastic rounding has no
// 1-credit floor) and the published cost-plus markup is silently false.
// Alarm-only: billing behavior is unchanged.
const alarmIfUnpriced = (model: ModelInfo, cost: number, usage: number): number => {
  if (cost === 0 && usage > 0 && !model.freeToRun) {
    // eslint-disable-next-line no-console -- alarm signal in pure pricing code shared with the browser bundle
    console.error(
      `[UNPRICED_MODEL] ${model.id} (${model.backend}) computed $0 for ${usage} tokens; its pricing map is missing or zero`
    );
  }
  return cost;
};

/**
 * Backends whose adapters forward cache reads only for a model whose priced record publishes
 * cache_read on every tier (publishesCacheReadRate in pricing.ts), since the 0.1x default is
 * Anthropic's discount, not theirs. A tier without cache_read on one of these backends bills
 * forwarded reads at its input rate (costAtTier). The gates in geminiBackend.ts and xaiBackend.ts
 * (@bike4mind/llm-adapters) apply publishesCacheReadRate to the same priced record settlement uses.
 * @internal Exported for pricing.ts and cliCompletions.ts; not a stable public API.
 */
export const PUBLISHED_CACHE_READ_BACKENDS: ReadonlySet<string> = new Set([ModelBackend.Gemini, ModelBackend.XAI]);

/** The per-token rates one pricing tier applies, in USD per token, as stored on a UsageEvent. */
export type AppliedRates = IUsageEventRates;

/**
 * What resolveAppliedRates prices: a whole ModelInfo, or the price fields of one with `offPeak`
 * spelled out, so a caller that copies the pricing has to decide whether the schedule comes along.
 */
export type RatedModel = ModelInfo | (Pick<ModelInfo, 'pricing' | 'backend'> & { offPeak: OffPeakPricing | undefined });

/**
 * The rates costAtTier applies for a request whose whole prompt is `tierBasisTokens` and that ran
 * at the instants `at`, with the cache-read and cache-write defaults and any off-peak discount
 * resolved, or null when the model has no priced tier. No instant means the list (peak) rate, so
 * usage that cannot say when it ran never bills the discount. A scheduled model also gets the
 * `offPeakMultiplier` already applied. The one place tier selection, cache-rate defaults and the
 * time-of-day schedule live, so a stamped rate can never disagree with the cost it explains.
 */
export const resolveAppliedRates = (
  model: RatedModel,
  tierBasisTokens: number,
  at: Date | readonly Date[] = []
):
  | (Required<Omit<AppliedRates, 'cacheWrite1h' | 'offPeakMultiplier' | 'imageInput'>> &
      Pick<AppliedRates, 'offPeakMultiplier' | 'imageInput'>)
  | null => {
  const tier = pricingTierForTokens(model, tierBasisTokens);
  // Guard against a malformed or non-tiered pricing map (e.g. a flat
  // {input:0,output:0} instead of a numeric-keyed tier). Missing tier pricing
  // means "no cost", not a crash in post-processing.
  const tierPricing = tier === null ? undefined : model.pricing[tier];
  if (tier === null || !tierPricing) return null;

  const scale = offPeakMultiplierAt(model.offPeak, at);
  return {
    tierKey: tier,
    input: tierPricing.input * scale,
    output: tierPricing.output * scale,
    cacheRead:
      (tierPricing.cache_read ??
        (PUBLISHED_CACHE_READ_BACKENDS.has(model.backend)
          ? tierPricing.input
          : tierPricing.input * CACHE_READ_MULTIPLIER)) * scale,
    cacheWrite: (tierPricing.cache_write ?? tierPricing.input * CACHE_WRITE_MULTIPLIER) * scale,
    ...(tierPricing.image_input !== undefined ? { imageInput: tierPricing.image_input * scale } : {}),
    ...(model.offPeak ? { offPeakMultiplier: scale } : {}),
  };
};

/** The per-token rate of a 1-hour cache write in a tier resolved by resolveAppliedRates. */
export const oneHourCacheWriteRate = (rates: Pick<AppliedRates, 'input'>): number =>
  rates.input * CACHE_WRITE_1H_MULTIPLIER;

// `cacheWrite1hTokens` is the part of `cacheCreationTokens` written with the 1-hour TTL.
const costAtTier = (
  model: ModelInfo,
  tierBasisTokens: number,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheCreationTokens: number,
  cacheWrite1hTokens = 0,
  at: Date | readonly Date[] = [],
  imageInputTokens = 0
): number => {
  const rates = resolveAppliedRates(model, tierBasisTokens, at);
  if (!rates) return 0;

  const oneHourWrites = Math.min(Math.max(cacheWrite1hTokens, 0), cacheCreationTokens);
  const imageTokens = Math.min(Math.max(imageInputTokens, 0), inputTokens);
  return (
    rates.input * (inputTokens - imageTokens) +
    (rates.imageInput ?? rates.input) * imageTokens +
    rates.output * outputTokens +
    rates.cacheRead * cacheReadTokens +
    rates.cacheWrite * (cacheCreationTokens - oneHourWrites) +
    oneHourCacheWriteRate(rates) * oneHourWrites
  );
};

/**
 * Compute USD cost for a text model call.
 *
 * Cache token accounting: Anthropic returns
 * `cache_read_input_tokens` and `cache_creation_input_tokens` separately from
 * `input_tokens` (they're already excluded from the input total). When provided,
 * we apply 0.1x input rate to reads and 1.25x input rate to writes. Models can
 * publish explicit `cache_read` / `cache_write` rates in their pricing tier to
 * override the multipliers.
 *
 * The pricing tier is picked on `tierBasisTokens` (default: `inputTokens`). `at` is when the call ran,
 * for a model with off-peak pricing; omitted, it bills the list rate. For usage that spans several
 * provider requests, prefer getTurnsCost.
 */
export const getTextModelCost = (
  model: ModelInfo,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number = 0,
  cacheCreationTokens: number = 0,
  tierBasisTokens: number = inputTokens,
  cacheWrite1hTokens: number = 0,
  at: Date | readonly Date[] = []
): number =>
  alarmIfUnpriced(
    model,
    costAtTier(
      model,
      tierBasisTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cacheWrite1hTokens,
      at
    ),
    inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens
  );

/**
 * USD cost of a completion priced request by request: each turn takes the tier for its own whole
 * prompt (input + cache read + cache write), and that tier's rates apply to every token class in it.
 * A turn carrying `startedAt` or `finishedAt` is priced at those instants (turnPricingInstants), others
 * at the list rate. Callers fall back to getTextModelCost on aggregates when they have no turns.
 */
export const getTurnsCost = (model: ModelInfo, turns: readonly TurnUsage[]): number => {
  let cost = 0;
  let unpricedUsage = 0;
  for (const turn of turns) {
    const cacheRead = turn.cacheReadInputTokens ?? 0;
    const cacheCreation = turn.cacheCreationInputTokens ?? 0;
    const turnCost = costAtTier(
      model,
      turn.inputTokens + cacheRead + cacheCreation,
      turn.inputTokens,
      turn.outputTokens,
      cacheRead,
      cacheCreation,
      turn.cacheWrite1hInputTokens ?? 0,
      turnPricingInstants(turn),
      turn.imageInputTokens
    );
    if (turnCost === 0) unpricedUsage += turn.inputTokens + turn.outputTokens + cacheRead + cacheCreation;
    cost += turnCost;
  }
  alarmIfUnpriced(model, 0, unpricedUsage);
  return cost;
};

/**
 * A model that is no longer the right thing to run, paired with what should replace it.
 * Served alongside the model list so the client can recognize a session pinned to a model
 * the picker has already hidden. Built by buildSupersededIndex in @bike4mind/llm-adapters, so
 * the replacement named here is the same one resolveDeprecatedModelId sends a pinned request to.
 */
export interface SupersededModelInfo {
  id: string;
  /** Display name, or the raw id when this deployment does not list the model. */
  name: string;
  replacementId: string;
  replacementName: string;
}

/** Returns true if the model is deprecated on or before the provided date (default: now). */
export const isModelDeprecated = (model: Pick<ModelInfo, 'deprecationDate'>, now: Date = new Date()): boolean => {
  if (!model.deprecationDate) return false;
  const todayYMD = new Date(now.toISOString().slice(0, 10));
  const cutoff = new Date(model.deprecationDate + 'T00:00:00Z');
  return todayYMD.getTime() >= cutoff.getTime();
};
