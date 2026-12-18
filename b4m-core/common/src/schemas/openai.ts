import { IMAGE_SIZE_CONSTRAINTS, ImageModels, isModelDeprecated } from '../models';
import { z } from 'zod';
import { ModelIdSchema, MAX_MODEL_ID_LENGTH } from './modelId';
import { MAX_THINKING_BUDGET_TOKENS } from '../constants/llmLimits';
import { BFL_IMAGE_MODELS } from './bfl';
import { XAI_IMAGE_MODELS } from './xai';
import { GEMINI_IMAGE_MODELS } from './gemini';
import { LOCAL_IMAGE_MODEL_PREFIX } from '../image/types';

export const ChatCompletionCreateInputSchema = z.object({
  // We are flexible about model name, since we'll validate it against the model info
  model: ModelIdSchema,
  imageModel: ModelIdSchema.optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  n: z.number().min(1).max(10).optional(),
  /**
   * Optional so "the caller expressed no output budget" stays distinguishable from
   * "the caller asked for exactly N". ChatCompletionProcess resolves the absent case
   * against the resolved model, which is the only layer that knows whether it reasons
   * inside the output budget (those need a larger default - see
   * reasonsWithinOutputBudget). A number here is treated as deliberate.
   */
  max_tokens: z.number().optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
  logit_bias: z.record(z.string(), z.number()).nullable().optional(),
  stream: z.boolean().optional(),
  thinking: z
    .object({
      enabled: z.boolean(),
      budget_tokens: z.number().int().positive().max(MAX_THINKING_BUDGET_TOKENS).optional(),
    })
    .optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant', 'system', 'function', 'tool']),
        content: z.string(),
      })
    )
    .optional(),
});
export type ChatCompletionCreateInput = z.infer<typeof ChatCompletionCreateInputSchema>;

export const OPENAI_IMAGE_MODELS = [
  ImageModels.GPT_IMAGE_1,
  ImageModels.GPT_IMAGE_1_5,
  ImageModels.GPT_IMAGE_1_MINI,
  ImageModels.GPT_IMAGE_2,
  ImageModels.GPT_IMAGE_2_5_SUNBURST,
  ImageModels.GPT_IMAGE_2_5_FLARE,
] as const;
export const ALL_IMAGE_MODELS = [
  ...OPENAI_IMAGE_MODELS,
  ...BFL_IMAGE_MODELS,
  ...XAI_IMAGE_MODELS,
  ...GEMINI_IMAGE_MODELS,
] as const;

export const OPENAI_GPT_IMAGE_1_IMAGE_SIZES = IMAGE_SIZE_CONSTRAINTS.GPT_IMAGE_1.sizes;
/** The UI presets plus the tier's non-resolution `autoSize`, which the picker cannot render. */
export const OPENAI_GPT_IMAGE_2_IMAGE_SIZES = [
  ...IMAGE_SIZE_CONSTRAINTS.GPT_IMAGE_2.sizes,
  IMAGE_SIZE_CONSTRAINTS.GPT_IMAGE_2.autoSize,
] as const;
export const BFL_IMAGE_SIZES = ['1024x768'] as const;

export const OPENAI_IMAGE_SIZES = [...OPENAI_GPT_IMAGE_1_IMAGE_SIZES] as const;
export const ALL_IMAGE_SIZES = [...OPENAI_IMAGE_SIZES, ...OPENAI_GPT_IMAGE_2_IMAGE_SIZES, ...BFL_IMAGE_SIZES] as const;
export const OpenAIImageSizeSchema = z.enum(OPENAI_IMAGE_SIZES);
export const ImageSizeSchema = z.union([
  z.enum(ALL_IMAGE_SIZES),
  z.string().regex(/^\d+x\d+$/, {
    error: "Size must be in format 'widthxheight'",
  }),
]);
export type OpenAIImageSize = z.infer<typeof OpenAIImageSizeSchema> | string;
export type ImageSizeFromSchema = z.infer<typeof ImageSizeSchema>;

// 'auto' is accepted but priced at the GPT-Image CEILING tier (the same as an explicit 'high'),
// because OpenAI chooses the render effort per request and image credits are held once, before
// the call, with no reconciliation afterwards. On gpt-image-2 @1024x1024 that is $0.211 rather
// than the $0.053 a mid-tier request costs. Pass an explicit tier to pay for that tier.
//
// OMITTING the field is not the same as 'auto': a GPT-Image generation with no quality is
// rendered and billed at 'medium'. The tier is pinned on the way to OpenAI rather than left to
// its auto-selection, so a bare request costs what it says and renders what it costs. Ask for
// 'auto' if you want OpenAI to choose the effort.
//
// 'xhigh' and 'max' are gpt-image-2.5 only (see EXTENDED_GPT_IMAGE_QUALITIES); any other GPT-Image
// model is rendered and billed at 'high' for them, via clampImageQualityForModel.
export const OPENAI_IMAGE_QUALITIES = ['standard', 'hd', 'low', 'medium', 'high', 'xhigh', 'max', 'auto'] as const;
export const OpenAIImageQualitySchema = z.enum(OPENAI_IMAGE_QUALITIES);
export type OpenAIImageQuality = z.infer<typeof OpenAIImageQualitySchema>;

/**
 * DALL-E-era tiers GPT-Image models still accept as aliases, rewritten to 'medium'/'high' by
 * toGptImageQuality in OpenAIImageService. Accepted, but not advertised as tiers of their own.
 */
export const LEGACY_IMAGE_QUALITY_ALIASES = ['standard', 'hd'] as const satisfies readonly OpenAIImageQuality[];

/** The tiers above 'high' that only the gpt-image-2.5 models accept. */
export const EXTENDED_GPT_IMAGE_QUALITIES = ['xhigh', 'max'] as const satisfies readonly OpenAIImageQuality[];
export type ExtendedGptImageQuality = (typeof EXTENDED_GPT_IMAGE_QUALITIES)[number];

/**
 * The tiers offered to the LLM in the image_generation tool schema: every accepted quality
 * except 'auto', whose price the model cannot reason about (see the note above). Omitting the
 * field is how a tool call defers to the user's saved preference, at that preference's price.
 *
 * Deliberately narrower than OPENAI_IMAGE_QUALITIES, which stays the API contract - an existing
 * caller sending 'auto' keeps working, it is simply priced honestly.
 */
export const TOOL_SELECTABLE_IMAGE_QUALITIES: readonly Exclude<OpenAIImageQuality, 'auto'>[] =
  OPENAI_IMAGE_QUALITIES.filter((quality): quality is Exclude<OpenAIImageQuality, 'auto'> => quality !== 'auto');

export const OPENAI_IMAGE_STYLES = ['vivid', 'natural'] as const;
export const OpenAIImageStyleSchema = z.enum(OPENAI_IMAGE_STYLES);
export type OpenAIImageStyle = z.infer<typeof OpenAIImageStyleSchema>;

/**
 * Alpha handling for gpt-image renders. `transparent` only yields real alpha when the
 * output format also carries an alpha channel (png or webp) - OpenAI rejects it alongside
 * jpeg. Ignored by every other provider (see OpenAIImageService.generate).
 */
export const OpenAIImageBackgroundSchema = z.enum(['transparent', 'opaque', 'auto']);
export type OpenAIImageBackground = z.infer<typeof OpenAIImageBackgroundSchema>;

/** Container for a generated image. `webp` is gpt-image only; BFL and Gemini take png/jpeg. */
export const ImageOutputFormatSchema = z.enum(['png', 'jpeg', 'webp']);
export type ImageOutputFormat = z.infer<typeof ImageOutputFormatSchema>;

/**
 * Degrade a shared output-format setting to what BFL and Gemini accept, so selecting
 * webp for gpt-image cannot fail an unrelated render after a model switch.
 */
export function toNonWebpOutputFormat(format?: ImageOutputFormat | null): 'png' | 'jpeg' | null | undefined {
  return format === 'webp' ? 'png' : format;
}

/**
 * Maps legacy/removed image model IDs to their current replacements.
 * Prevents Zod validation failures when clients send stale persisted model names.
 *
 * Values are constrained to `ALL_IMAGE_MODELS` so a remap target can never point at
 * a model that the schema would itself reject. If a target model is later retired,
 * re-point its entry to the current replacement rather than deleting it - clients may
 * still hold the legacy key in persisted state. When adding an entry, bump the
 * `llm-settings` persist `version` in LLMContext so existing clients re-run the remap.
 *
 * Only `flux-dev` is aliased among the recently removed Flux ids. It was a general
 * text-to-image model with a confirmed stale client, so remapping to the
 * current BFL standard is safe and faithful. `flux-pro-1.0-canny` and
 * `flux-pro-1.0-depth` are intentionally left as hard validation errors: they were
 * never UI-selectable (nothing persists them, and no alerts show callers sending them)
 * and they are structural-control models - silently remapping them to a plain
 * text-to-image model would drop the control image and return the wrong kind of result,
 * so a clear "unsupported model" error is the more honest response.
 *
 * The three `grok-2-image*` ids are the prior xAI image-model ids, all superseded
 * in the enum by `grok-imagine-image-quality`. The id went through an un-aliased
 * rename chain - `grok-2-image-1212` (original) -> `grok-2-image` -> `grok-2-image-gen`
 * -> `grok-imagine-image-quality` - so any of the three could survive in stale
 * persisted client state (`grok-2-image-1212` was the one actually observed). All are
 * xAI text-to-image models, so remapping to the current id is a faithful
 * same-provider, same-modality replacement.
 *
 * `gpt-image-1` stays in the enum (cost tables and size constraints still key off it) but
 * OpenAI has retired it and its catalog row is past its `deprecationDate`, so it is no longer
 * an available model: a stale selection reaching the image worker failed there with "is not
 * available". It maps to gpt-image-2, the same successor the chat image tool already used.
 */
export const LEGACY_IMAGE_MODEL_MAP: Record<string, (typeof ALL_IMAGE_MODELS)[number]> = {
  [ImageModels.GPT_IMAGE_1]: ImageModels.GPT_IMAGE_2, // retired by OpenAI -> current GPT-Image
  'dall-e-3': ImageModels.GPT_IMAGE_2,
  'dall-e-2': ImageModels.GPT_IMAGE_2,
  'flux-dev': ImageModels.FLUX_PRO_1_1, // removed model -> live BFL standard
  'grok-2-image-1212': ImageModels.GROK_IMAGINE_IMAGE_QUALITY, // original xAI image id -> current id
  'grok-2-image': ImageModels.GROK_IMAGINE_IMAGE_QUALITY, // intermediate xAI image id -> current id
  'grok-2-image-gen': ImageModels.GROK_IMAGINE_IMAGE_QUALITY, // intermediate xAI image id -> current id
};

/**
 * Image models still served until a provider shutdown date, with the successor each redirects to
 * from that UTC day (the day getAvailableModels stops listing it). Resolved per request, so these
 * need no LLMContext persist bump. Must match DEPRECATED_MODEL_MAP and REDIRECT_NOT_BEFORE in
 * llm-adapters/src/resolveDeprecatedModel.ts, which resolveDeprecatedModel.test.ts enforces.
 */
export const SCHEDULED_IMAGE_MODEL_SUNSETS: Readonly<
  Record<string, { from: string; successor: (typeof ALL_IMAGE_MODELS)[number] }>
> = {
  [ImageModels.GPT_IMAGE_2]: { from: '2027-02-10', successor: ImageModels.GPT_IMAGE_2_5_SUNBURST },
  [ImageModels.GEMINI_2_5_FLASH_IMAGE]: { from: '2027-03-15', successor: ImageModels.GEMINI_3_1_FLASH_IMAGE },
};

const hasOwn = (table: object, key: string) => Object.prototype.hasOwnProperty.call(table, key);

/**
 * The current id for a legacy/retired image model id, following a scheduled sunset once its date
 * has passed; any other value is returned unchanged. Takes one argument so it can be a
 * z.preprocess callback.
 */
export function resolveLegacyImageModel<T>(model: T): T | (typeof ALL_IMAGE_MODELS)[number] {
  if (typeof model !== 'string') return model;
  const current = hasOwn(LEGACY_IMAGE_MODEL_MAP, model) ? LEGACY_IMAGE_MODEL_MAP[model] : model;
  const sunset = hasOwn(SCHEDULED_IMAGE_MODEL_SUNSETS, current) ? SCHEDULED_IMAGE_MODEL_SUNSETS[current] : undefined;
  if (sunset && isModelDeprecated({ deprecationDate: sunset.from })) return sunset.successor;
  return current;
}

/** Upper bound on `n` for one image generation request, whichever provider renders it. */
export const MAX_IMAGES_PER_REQUEST = 10;

/** A self-hosted `local-image/<checkpoint>` id; the image job request accepts the same shape. */
export const LocalImageModelIdSchema = z
  .string()
  .max(MAX_MODEL_ID_LENGTH)
  .regex(new RegExp(`^${LOCAL_IMAGE_MODEL_PREFIX}(?=.*\\S)[\\w.:/ -]+$`));

export const OpenAIImageGenerationInput = z.object({
  prompt: z.string(),
  model: z.preprocess(
    resolveLegacyImageModel,
    // Self-hosted image models are namespaced `local-image/<checkpoint>` and are
    // not part of the static enum (the checkpoint set is discovered at runtime
    // from the local backend), so accept them via a pattern - same approach as
    // ImageSizeSchema above. The suffix allows spaces and forward slashes because
    // A1111/SD.Next checkpoint names can contain both (e.g. "Deliberate v2",
    // "anime/foo.safetensors"); the `local-image/` prefix stays anchored. The
    // leading (?=.*\S) lookahead requires at least one non-whitespace character
    // so an all-blank suffix (e.g. "local-image/   ") is rejected.
    z.union([z.enum(ALL_IMAGE_MODELS), LocalImageModelIdSchema])
  ),
  n: z.number().min(1).max(MAX_IMAGES_PER_REQUEST).optional(),
  // 'auto' is valid here and bills at the ceiling tier - see OPENAI_IMAGE_QUALITIES.
  quality: OpenAIImageQualitySchema.optional(),
  response_format: z.enum(['b64_json', 'url']).optional(),
  size: ImageSizeSchema.nullable().optional(),
  style: OpenAIImageStyleSchema.optional(),
  background: OpenAIImageBackgroundSchema.nullable().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  aspect_ratio: z.string().optional(),
});
