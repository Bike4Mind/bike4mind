import { z } from 'zod';
import { supportsAssistantPrefill, supportsToolChanges, supportsToolSearch } from '../claudeToolCapabilities';
import { imageModelProfile } from '../image/profiles';
import { ModelBackend, type ModelInfo } from '../models';
import { getTextModelCreditsPer1M } from '../pricing';
import type { ReasoningEffort } from '../types/common';
import type { ImageModelCapabilities, ImageSizing } from '../utils/imageCapabilities';
import { CompletionReasoningEffortSchema } from './cliCompletions';
import { OpenAIImageQualitySchema } from './openai';
import { paginatedResponseSchema } from './pagination';

/**
 * The public projection of `ModelInfo` served by `GET /api/v1/models`.
 *
 * Deliberately narrower than `ModelInfo`: every field here is one an integrator can pin, so
 * internal catalog fields (`adapterFamily`, `dispatchProfile`, `rank`, `pricing`, `logoFile`)
 * stay off the wire. Price is published only as the credits billing charges, never the provider's
 * USD cost behind them. The legacy `GET /api/models` keeps serving the full internal type to the
 * SPA and CLI. Wire fields are snake_case (CONVENTIONS.md section 2).
 */

// Shared with GET /api/v1/image-models (schemas/imageModels.ts).
export const PublicImageSizingSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('presets'),
    presets: z.array(z.string()).describe('Accepted `size` values, as `WxH`.'),
    default_size: z.string(),
  }),
  z.object({
    kind: z.literal('constrained'),
    presets: z.array(z.string()).describe('Suggested `size` values; any `WxH` meeting `constraints` is accepted.'),
    default_size: z.string(),
    auto_size: z.string().describe('The `size` value that lets the provider choose.'),
    constraints: z.object({
      max_edge: z.number().int(),
      min_total_pixels: z.number().int(),
      max_total_pixels: z.number().int(),
      edge_multiple: z.number().int().describe('Both edges must be a multiple of this.'),
      max_aspect_ratio: z.number().describe('Longest edge divided by shortest edge.'),
    }),
  }),
  z.object({
    kind: z.literal('dimensions'),
    presets: z.array(z.string()),
    default_size: z.string(),
    min_width: z.number().int(),
    max_width: z.number().int(),
    min_height: z.number().int(),
    max_height: z.number().int(),
    step: z.number().int().describe('`width` and `height` are rounded to the nearest multiple of this.'),
  }),
  z.object({ kind: z.literal('aspect_ratio').describe('Takes an `aspect_ratio` such as `16:9`, not a `size`.') }),
  z.object({
    kind: z.literal('input_image').describe('Sized by the input image; takes no `size`.'),
    aspect_ratio: z.boolean().describe('Whether an `aspect_ratio` override is honoured.'),
  }),
  z.object({ kind: z.literal('fixed').describe('The provider takes no size at all.') }),
]);

export const PublicImageCapabilitiesSchema = z.object({
  sizing: PublicImageSizingSchema,
  supports: z.object({
    transparent_background: z.boolean().describe("`background: 'transparent'` yields real alpha."),
    seed: z.boolean(),
    qualities: z.array(OpenAIImageQualitySchema).describe('Accepted `quality` tiers; empty when none is taken.'),
    max_images: z.number().int().describe('Most images one request may ask for via `n`.'),
    max_reference_images: z
      .number()
      .int()
      .describe(
        'Most `referenceImageFabFileIds` honoured on generation; 0 when the model takes none. ' +
          'FLUX.2 edits take one fewer, as the source uses a slot.'
      ),
    edit: z.boolean().describe('Accepted by `POST /api/v1/image-edits`.'),
    requires_input_image: z.boolean(),
  }),
});

export const PublicModelCreditsPer1MTokensSchema = z.object({
  input: z.number().describe('Credits per 1M input tokens.'),
  output: z.number().describe('Credits per 1M output tokens.'),
  cached_input: z
    .number()
    .nullable()
    .describe(
      'Credits per 1M input tokens served from the provider prompt cache. Null where cached tokens are ' +
        'not billed separately, so they cost the `input` rate.'
    ),
});

export const PublicModelSchema = z.object({
  id: z.string().describe('Pass as `model` on the generation endpoints.'),
  name: z.string(),
  type: z.enum(['text', 'image', 'speech-to-text', 'video']),
  backend: z.enum(ModelBackend).describe('The provider that serves the model.'),
  description: z.string().nullable(),
  blurb: z
    .string()
    .nullable()
    .describe(
      'How Studio introduces the model on its card: one line on what it is best at. Display text; may change. ' +
        'Set on catalog image models; null otherwise.'
    ),
  provider_label: z
    .string()
    .nullable()
    .describe(
      'The provider as shown to people (`OpenAI`, `Black Forest Labs`), where `backend` is the id. Display text. ' +
        'Set on catalog image models; null otherwise.'
    ),
  context_window: z.number().int().describe('Input context, in tokens.'),
  max_output_tokens: z.number().int(),
  supports_streaming: z.boolean(),
  supports_thinking: z.boolean(),
  reasons_within_output_budget: z
    .boolean()
    .describe(
      'Whether reasoning tokens are spent inside `max_output_tokens` on every turn. When true, a small ' +
        '`max_tokens` can be used up by reasoning alone and return an empty reply, so leave room above ' +
        'the answer you expect.'
    ),
  reasoning_efforts: z
    .array(CompletionReasoningEffortSchema)
    .describe(
      'The `reasoningEffort` levels this model acts on, lowest first; empty when it ignores the option. ' +
        '`none` is listed only where it turns reasoning off. Each level is mapped to the nearest one the ' +
        'provider offers. A listed level can still be dropped on one request: some OpenAI models drop it on ' +
        'tool turns, and Claude models with a fixed thinking budget drop it when `max_tokens` leaves no room ' +
        'for the budget plus the answer.'
    ),
  supports_tools: z.boolean(),
  supports_tool_search: z
    .boolean()
    .describe(
      'Whether the model accepts the tool search server tool and `defer_loading: true` on tool definitions, ' +
        'so a large tool catalog is searched on demand instead of loaded into context up front. Describes the ' +
        'model: `/api/ai/v1/completions` honours it for every model with this flag set, whether its `backend` is ' +
        '`anthropic` or `bedrock`.'
    ),
  supports_tool_changes: z
    .boolean()
    .describe(
      'Whether a system-role message can carry `tool_addition` and `tool_removal` blocks, which add or ' +
        'remove a declared tool mid-conversation. Describes the model: `/api/ai/v1/completions` honours it only for ' +
        'models whose `backend` is `anthropic`; a `bedrock` model with this flag set is refused there with ' +
        '`errorCode: "tool_changes_unsupported"`.'
    ),
  supports_assistant_prefill: z
    .boolean()
    .describe(
      'Whether `/api/ai/v1/completions` accepts a final assistant message for the model to continue. When false, ' +
        'a text prefill returns `400` with `errorCode: "assistant_prefill_unsupported"`; server-tool continuations are allowed. On Claude models that accept ' +
        'assistant prefill, it cannot be combined with `thinking`.'
    ),
  supports_vision: z.boolean(),
  deprecation_date: z.string().nullable().describe('`YYYY-MM-DD`; null when no retirement is scheduled.'),
  replaced_by: z.string().nullable().describe('The id of the recommended successor, when there is one.'),
  image: PublicImageCapabilitiesSchema.nullable().describe(
    'Size rules and supported parameters. Present on image models only; null for every other type.'
  ),
  credits_per_1m_tokens: PublicModelCreditsPer1MTokensSchema.nullable().describe(
    'What a call is billed, in credits per 1M tokens, at the base context tier and the list rate. Use it to ' +
      'compare models by cost. A model with off-peak pricing lists its peak rate here and bills less outside its ' +
      'peak hours. Null on non-text models and on any model with no published price; never 0 for an unpriced model.'
  ),
});

export const ListModelsResponseSchema = paginatedResponseSchema(PublicModelSchema);

export type PublicImageCapabilities = z.infer<typeof PublicImageCapabilitiesSchema>;
export type PublicModel = z.infer<typeof PublicModelSchema>;
export type PublicModelCreditsPer1MTokens = z.infer<typeof PublicModelCreditsPer1MTokensSchema>;

export type PublicImageSizing = z.infer<typeof PublicImageSizingSchema>;

export function toPublicImageSizing(sizing: ImageSizing): PublicImageSizing {
  switch (sizing.kind) {
    case 'presets':
      return { kind: 'presets', presets: [...sizing.presets], default_size: sizing.defaultSize };
    case 'constrained': {
      const { maxEdge, minTotalPixels, maxTotalPixels, edgeMultiple, maxAspectRatio } = sizing.constraints;
      return {
        kind: 'constrained',
        presets: [...sizing.presets],
        default_size: sizing.defaultSize,
        auto_size: sizing.autoSize,
        constraints: {
          max_edge: maxEdge,
          min_total_pixels: minTotalPixels,
          max_total_pixels: maxTotalPixels,
          edge_multiple: edgeMultiple,
          max_aspect_ratio: maxAspectRatio,
        },
      };
    }
    case 'dimensions':
      return {
        kind: 'dimensions',
        presets: [...sizing.presets],
        default_size: sizing.defaultSize,
        min_width: sizing.minWidth,
        max_width: sizing.maxWidth,
        min_height: sizing.minHeight,
        max_height: sizing.maxHeight,
        step: sizing.step,
      };
    case 'aspectRatio':
      return { kind: 'aspect_ratio' };
    case 'inputImage':
      return { kind: 'input_image', aspect_ratio: sizing.aspectRatio };
    case 'fixed':
      return { kind: 'fixed' };
  }
}

function toPublicImageCapabilities(image: ImageModelCapabilities): PublicImageCapabilities {
  const { supports } = image;
  return {
    sizing: toPublicImageSizing(image.sizing),
    supports: {
      transparent_background: supports.transparentBackground,
      seed: supports.seed,
      qualities: [...supports.qualities],
      max_images: supports.maxImages,
      max_reference_images: supports.maxReferenceImages,
      edit: supports.edit,
      requires_input_image: supports.requiresInputImage,
    },
  };
}

/**
 * Reasoning behaviour the route computes in llm-adapters (reasonsWithinOutputBudget,
 * reasoningEffortsFor), which this package cannot import.
 */
export interface PublicModelReasoning {
  reasonsWithinOutputBudget: boolean;
  reasoningEfforts: ReasoningEffort[];
}

export function toPublicModel(model: ModelInfo, reasoning: PublicModelReasoning): PublicModel {
  const profile = imageModelProfile(model.id);
  return {
    id: model.id,
    name: model.name,
    type: model.type,
    backend: model.backend,
    description: model.description ?? null,
    blurb: profile?.blurb ?? null,
    provider_label: profile?.providerLabel ?? null,
    context_window: model.contextWindow,
    max_output_tokens: model.max_tokens,
    supports_streaming: model.can_stream ?? false,
    supports_thinking: model.can_think ?? false,
    reasons_within_output_budget: reasoning.reasonsWithinOutputBudget,
    reasoning_efforts: reasoning.reasoningEfforts,
    supports_tools: model.supportsTools ?? false,
    supports_tool_search: supportsToolSearch(model),
    supports_tool_changes: supportsToolChanges(model),
    supports_assistant_prefill: supportsAssistantPrefill(model),
    supports_vision: model.supportsVision ?? false,
    deprecation_date: model.deprecationDate ?? null,
    replaced_by: model.replacedBy ?? null,
    image: model.image ? toPublicImageCapabilities(model.image) : null,
    credits_per_1m_tokens: toPublicCreditsPer1M(model),
  };
}

function toPublicCreditsPer1M(model: ModelInfo): PublicModelCreditsPer1MTokens | null {
  const rates = getTextModelCreditsPer1M(model);
  return rates ? { input: rates.input, output: rates.output, cached_input: rates.cachedInput } : null;
}
