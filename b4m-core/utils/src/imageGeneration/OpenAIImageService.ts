import { AIImageService, ImageEditOptions, ImageEditResponse } from './AIImageService';
import OpenAI from 'openai';
import { randomUUID } from 'node:crypto';
import {
  observeImageProviderUsage,
  sanitizeImageProviderUsage,
  type ImageProviderUsageObserver,
  type IImageProviderUsage,
} from '@bike4mind/common';
import { ImageGenerateParams } from 'openai/resources/images';
import { Logger } from '@bike4mind/observability';
import { toProviderEndUserId } from '@bike4mind/llm-adapters/endUserId';
import {
  fallbackImageSize,
  IMAGE_SIZE_CONSTRAINTS,
  clampImageQualityForModel,
  ImageModels,
  isGPTImageModel,
  isSupportedImageSize,
  rejectsTransparentBackground,
  resolveGptImageGenerateSize,
  type ImageOutputFormat,
  type OpenAIImageBackground,
  type OpenAIImageQuality,
} from '@bike4mind/common';
import { invokeImageProcessor, downloadImageAsBuffer } from './imageProcessorUtils';
import { sniffImageFormat } from './sniffImageFormat';
import { ImageInputRejectedError, ImageModerationBlockedError } from './imageGenerationErrors';

// Re-exported for existing importers that pull it from this module.
export { ImageModerationBlockedError };

// gpt-image's edit endpoint takes png/webp/jpg sources up to this size.
// @see https://platform.openai.com/docs/api-reference/images/createEdit
const GPT_IMAGE_MAX_INPUT_BYTES = 50 * 1024 * 1024;

// The image-generation Lambda has a 10-minute timeout. The OpenAI SDK's default
// request timeout is also 10 minutes, so a hung/slow request (e.g. gpt-image-2
// reasoning renders) expires at the same moment the Lambda is hard-killed - the
// SDK's timeout error never fires and the handler's catch never writes a failure
// back to the quest, leaving the user on an eternal spinner. Capping the
// client well under the Lambda budget guarantees a catchable timeout, and
// maxRetries: 0 keeps total time bounded under that budget.
const OPENAI_IMAGE_CLIENT_OPTS = { timeout: 8 * 60 * 1000, maxRetries: 0 } as const;

// Alternative image models with different content policies, surfaced to users
// whose prompt is blocked by OpenAI's safety system. Flux Pro in
// particular handles a broader range of prompts than gpt-image-*.
const ALTERNATIVE_IMAGE_MODELS = 'Flux Pro, Flux Dev, or Grok';

// GPT-Image models accept these quality values on both the generate and edit endpoints -
// not the raw ImageGenerateParams/ImageEditParams `quality` union, which spans every model
// (dall-e-2/3's 'standard'/'hd' included), but the SDK's own per-model prose on that field
// ("high, medium and low are supported for the GPT image models") plus the live
// /images/edits behavior. DALL-E's legacy 'standard'/'hd' pair is mapped away by
// mapQualityForModel upstream before it reaches here. 'xhigh'/'max' are gpt-image-2.5 only and
// are stepped down to 'high' for other models (clampImageQualityForModel).
const GPT_IMAGE_QUALITY_VALUES = ['low', 'medium', 'high', 'xhigh', 'max', 'auto'] as const;
type GptImageQuality = (typeof GPT_IMAGE_QUALITY_VALUES)[number];

// openai 6.x's `quality` unions predate gpt-image-2.5's 'xhigh'/'max', which the API accepts.
// Narrowed to the SDK's spelling here, the one place a quality crosses into an SDK call.
type SdkGptImageQuality = 'low' | 'medium' | 'high' | 'auto';
const toSdkQuality = (quality: GptImageQuality): SdkGptImageQuality => quality as SdkGptImageQuality;

function isGptImageQuality(value: unknown): value is GptImageQuality {
  return typeof value === 'string' && (GPT_IMAGE_QUALITY_VALUES as readonly string[]).includes(value);
}

/**
 * Normalizes a requested quality to the tier a GPT-Image model actually accepts, or
 * undefined when it maps to nothing usable. The 'standard'/'hd' translation must stay
 * in step with OpenAIImageCostCalculator.normalizeInput (services) and
 * ImageGeneration's mapQualityForModel, which bill against the mapped tier - if they
 * diverge, the user is charged one tier and rendered another.
 *
 * 'auto' is the one value deliberately forwarded unresolved: OpenAI picks the effort per
 * request, so the services-side calculator prices it at the highest tier it could render
 * rather than pretending to know the tier. Do not "fix" that by pinning 'auto' here without
 * repricing it there. (Named symbols are left out on purpose - services depends on utils, not
 * the reverse, so nothing in this package can import or rename-track them.)
 *
 * An absent quality still maps to undefined here, which drops the parameter and lets OpenAI
 * apply its own 'auto'. On the generation path that state is no longer reachable: both
 * dispatch sites in services pin an omitted tier to the tier they bill before calling in, so
 * the render matches the charge. The edit path does not pin, and is priced separately.
 * Keep this a pure mapper - the pin belongs with the code that also holds the credits.
 */
export function toGptImageQuality(
  quality: string | null | undefined,
  model: string | null | undefined
): GptImageQuality | undefined {
  const mapped = clampImageQualityForModel(
    model,
    quality === 'standard' ? 'medium' : quality === 'hd' ? 'high' : quality
  );
  return isGptImageQuality(mapped) ? mapped : undefined;
}

// The request fields that carry the caller's own images (`image[0]` is the edit source, later
// entries reference images). A 400 naming one is that image being refused, not an incident.
const USER_IMAGE_PARAM = /^(image|mask)(\[\d+\])?$/;

/**
 * Flat, Slack-safe fields for logging an OpenAI API error. The provider text goes under
 * `errorMessage`: the structured logger's own `message` key overwrites a `message` field.
 */
function apiErrorLogFields(error: InstanceType<typeof OpenAI.APIError>) {
  return {
    status: error.status,
    code: error.code,
    type: error.type,
    param: error.param,
    errorMessage: error.message,
    requestId: error.requestID,
  };
}

/**
 * An ImageInputRejectedError when OpenAI refused one of the caller's images (unreadable data, an
 * unsupported format), or null for any other failure. The caller reports it at warn: the user's
 * file is the problem, and resending it fails the same way.
 */
export function buildInputRejectedError(error: InstanceType<typeof OpenAI.APIError>): ImageInputRejectedError | null {
  if (error.status !== 400 || typeof error.param !== 'string' || !USER_IMAGE_PARAM.test(error.param)) {
    return null;
  }
  const what = error.param.startsWith('mask') ? 'mask' : 'image';
  // The SDK prefixes the provider's text with the status ("400 Invalid image data.").
  const detail = error.message.replace(/^\d{3}\s+/, '');
  return new ImageInputRejectedError(
    `OpenAI could not use the ${what} you supplied (${detail}). Try a different PNG, JPEG or WebP image.`,
    { reason: 'provider_rejected_input', provider: 'openai', ...apiErrorLogFields(error) }
  );
}

// Only appends "..." when the prompt is actually cut, so a short prompt in a log line
// doesn't misleadingly read as truncated.
const truncatePromptForLog = (prompt: string): string => (prompt.length > 100 ? `${prompt.slice(0, 100)}...` : prompt);

/**
 * Builds a user-friendly error when OpenAI's safety system blocks an image
 * request, guiding the user to rephrase or switch to an alternative model.
 * Returns null when the error is not a content-policy / moderation block, so
 * callers can fall through to generic error handling.
 *
 * A plain `status === 400` is treated as a likely moderation block only
 * when no more specific OpenAI `code` is present - genuine parameter errors
 * (which carry a `code`/`param`) should not masquerade as content-policy blocks.
 * The known content-policy codes are matched explicitly: gpt-image-* uses
 * `moderation_blocked`, while DALL-E 3 (generation-only) uses
 * `content_policy_violation`.
 */
const CONTENT_POLICY_ERROR_CODES = ['moderation_blocked', 'content_policy_violation'];

export function buildModerationBlockedError(
  error: InstanceType<typeof OpenAI.APIError>
): ImageModerationBlockedError | null {
  const isModerationBlocked = typeof error.code === 'string' && CONTENT_POLICY_ERROR_CODES.includes(error.code);
  const isUnspecified400 = error.status === 400 && !error.code;
  if (!isModerationBlocked && !isUnspecified400) {
    return null;
  }

  const requestId = (error as { requestID?: string }).requestID || 'unknown';
  return new ImageModerationBlockedError(
    `⚠️ Your image request was blocked by OpenAI's content policy. This can happen for various reasons:\n\n` +
      `1. The prompt may contain terms that trigger safety filters\n` +
      `2. Try rephrasing your prompt with more neutral language\n` +
      `3. Avoid potentially sensitive topics or explicit content\n\n` +
      `Tip: Switch to an alternative model with different content policies — e.g. ${ALTERNATIVE_IMAGE_MODELS} — which may accept this prompt.\n\n` +
      `If you believe this is an error, you can report it to OpenAI with request ID: ${requestId}`,
    requestId
  );
}

export type OpenAIImageGenerationOptions = Omit<ImageGenerateParams, 'prompt' | 'quality'> & {
  quality?: OpenAIImageQuality | null;
  safety_tolerance?: number;
  prompt_upsampling?: boolean;
  seed?: number | null;
  output_format?: ImageOutputFormat | null;
  imagePrompt?: string;
  /**
   * Extra gpt-image style-anchor images, appended after `imagePrompt` in the order given.
   * Only the gpt-image edit endpoint reads them; the dall-e-2 variation endpoint takes a
   * single image and drops them with a warning. Callers cap the count (MAX_REFERENCE_IMAGES).
   */
  referenceImages?: string[];
  /**
   * Asserts that `imagePrompt`/`referenceImages` (when URLs, not data URLs) were freshly produced
   * by `BaseStorage.getSignedUrl` in this same request - never set from a caller- or
   * provider-supplied string. Lets those URLs through the self-host storage-origin exemption in
   * `downloadImageAsBuffer`. See that function's doc comment.
   */
  trustConfiguredStorageOrigin?: boolean;
};

/**
 * Resolve the alpha/container pair gpt-image accepts. OpenAI rejects
 * `background: 'transparent'` together with jpeg (no alpha channel), so a transparent
 * request promotes the container to png rather than failing the whole render.
 * gpt-image-2 rejects `background: 'transparent'` outright, so it is dropped there
 * (falling back to OpenAI's own default) with a warning instead of 400-ing the whole
 * request - this is the single backstop for every call site (generate/edit, tool call
 * or queue handler, explicit model selection or default), so `model` must be the
 * fully-resolved model actually sent to OpenAI, not a pre-fallback value.
 * Returns the fields to spread onto the request; absent keys mean "let OpenAI default".
 */
export function resolveGptImageOutputOptions(
  background: OpenAIImageBackground | null | undefined,
  outputFormat: ImageOutputFormat | null | undefined,
  warnings: string[],
  model?: string | null
): { background?: OpenAIImageBackground; output_format?: ImageOutputFormat } {
  const resolved: { background?: OpenAIImageBackground; output_format?: ImageOutputFormat } = {};
  if (background) {
    resolved.background = background;
  }
  if (outputFormat) {
    resolved.output_format = outputFormat;
  }
  if (background === 'transparent' && rejectsTransparentBackground(model)) {
    delete resolved.background;
    warnings.push(`${model} does not support background: 'transparent'; background parameter removed`);
  }
  if (resolved.background === 'transparent' && outputFormat === 'jpeg') {
    resolved.output_format = 'png';
    warnings.push(
      "Transparent background requires an alpha-capable format; output_format changed from 'jpeg' to 'png'"
    );
  }
  return resolved;
}

export class OpenAIImageService extends AIImageService {
  constructor(
    apiKey: string,
    logger: Logger,
    imageProcessorLambdaName?: string,
    private readonly usageObserver?: ImageProviderUsageObserver
  ) {
    super(apiKey, logger, imageProcessorLambdaName);
  }

  private observeUsage(
    response: unknown,
    method: IImageProviderUsage['method'],
    requestedModel: string | undefined,
    client: OpenAI
  ): void {
    if (!this.usageObserver) return;
    let usage: IImageProviderUsage;
    try {
      usage = observeImageProviderUsage(
        response,
        method,
        randomUUID(),
        requestedModel,
        client.baseURL === 'https://api.openai.com/v1' ? 'native_openai' : 'unverified'
      );
    } catch {
      usage = sanitizeImageProviderUsage(undefined);
    }
    try {
      this.usageObserver(usage);
    } catch {
      return;
    }
  }

  /** Fetches an image (URL or data URL) and prepares it for `model` (see toUploadFile). */
  private async toImageFile(
    source: string,
    baseName: string,
    model: string | null | undefined,
    trustConfiguredStorageOrigin = false
  ): Promise<File> {
    const buffer = await downloadImageAsBuffer(source, { trustConfiguredStorageOrigin });
    return this.toUploadFile(buffer, baseName, model);
  }

  /**
   * Prepares a source image for upload to `model`. gpt-image takes png/webp/jpg up to 50MB, so
   * those go as-is. Everything else is coerced to the PNG-under-4MB form dall-e-2 requires by
   * the ImageProcessor Lambda, whose synchronous payload caps its input at ~4.4MB - routing a
   * gpt-image source through it made any larger image (our own renders included) uneditable.
   * `pngOnly` is for an image paired with a mask, which OpenAI requires in the same format
   * (the mask is always PNG).
   */
  private async toUploadFile(
    buffer: Buffer,
    baseName: string,
    model: string | null | undefined,
    { pngOnly = false }: { pngOnly?: boolean } = {}
  ): Promise<File> {
    const passthroughFormat =
      isGPTImageModel(model) && buffer.length <= GPT_IMAGE_MAX_INPUT_BYTES ? sniffImageFormat(buffer) : undefined;
    if (passthroughFormat && (!pngOnly || passthroughFormat.mimeType === 'image/png')) {
      return new File([buffer], `${baseName}.${passthroughFormat.extension}`, { type: passthroughFormat.mimeType });
    }

    if (!this.imageProcessorLambdaName) {
      throw new Error(
        'ImageProcessor Lambda name is required for image processing. Please provide it when creating the image service.'
      );
    }
    const pngBuffer = await invokeImageProcessor(buffer, this.imageProcessorLambdaName, 4); // 4MB max for dall-e-2
    return new File([pngBuffer], `${baseName}.png`, { type: 'image/png' });
  }

  /**
   * Converts style-anchor sources into files, in the order given. Parallel on purpose: each
   * source costs a download (plus an ImageProcessor Lambda round trip when it cannot pass
   * through as-is), and serialized those would eat a meaningful share of the 8-minute client budget (OPENAI_IMAGE_CLIENT_OPTS).
   */
  private async toReferenceImageFiles(
    sources: string[] | undefined,
    model: string,
    trustConfiguredStorageOrigin = false
  ): Promise<File[]> {
    if (!sources?.length) {
      return [];
    }
    return Promise.all(
      sources.map((source, i) => this.toImageFile(source, `reference-${i + 1}`, model, trustConfiguredStorageOrigin))
    );
  }

  async generate(prompt: string, options: OpenAIImageGenerationOptions): Promise<string[]> {
    const openai = new OpenAI({ apiKey: this.apiKey, ...OPENAI_IMAGE_CLIENT_OPTS });
    Logger.log('Generating image... with these params: ', options);

    try {
      // Remove BFL-specific parameters since OpenAI doesn't use them. `background` and
      // `output_format` are pulled out here and re-applied only on the gpt-image branch,
      // which is the only family that accepts them.
      const {
        safety_tolerance,
        prompt_upsampling,
        seed: bflSeed,
        output_format,
        background,
        imagePrompt,
        referenceImages,
        trustConfiguredStorageOrigin = false,
        stream,
        ...openaiOptions
      } = options;
      openaiOptions.user = toProviderEndUserId(openaiOptions.user);

      const parameterWarnings: string[] = [];
      let gptImageOutputOptions: ReturnType<typeof resolveGptImageOutputOptions> = {};
      // Declared here (not inside the if-block below) so the debug-log flush after the
      // if/else can report it for both branches.
      const modelName = options.model || ImageModels.GPT_IMAGE_1_5;

      // GPT-Image specific parameter validation and graceful fallback
      if (isGPTImageModel(options.model)) {
        openaiOptions.model = modelName;

        gptImageOutputOptions = resolveGptImageOutputOptions(background, output_format, parameterWarnings, modelName);

        // Remove unsupported parameters with warnings
        if (openaiOptions.style) {
          parameterWarnings.push(
            `Style parameter ('${openaiOptions.style}') is not supported by ${modelName} and was removed`
          );
          delete openaiOptions.style;
        }

        if (openaiOptions.response_format) {
          delete openaiOptions.response_format;
        }

        // GPT-Image models bill by quality tier (see validateUserCredits upstream), so an
        // accepted value must actually reach OpenAI - only an unmappable value is dropped.
        if (openaiOptions.quality) {
          const mappedQuality = toGptImageQuality(openaiOptions.quality, modelName);
          if (mappedQuality) {
            openaiOptions.quality = toSdkQuality(mappedQuality);
          } else {
            parameterWarnings.push(
              `Quality parameter ('${openaiOptions.quality}') is not supported by ${modelName} and was removed`
            );
            delete openaiOptions.quality;
          }
        }

        const resolvedSize = resolveGptImageGenerateSize(modelName, openaiOptions.size);
        if (resolvedSize !== openaiOptions.size) {
          if (openaiOptions.size) {
            parameterWarnings.push(
              `Size '${openaiOptions.size}' is not supported by ${modelName}, changed to '${resolvedSize}'`
            );
          }
          openaiOptions.size = resolvedSize;
        }

        // Remove any custom dimensions (width/height) as GPT-Image models use fixed sizes
        if ('width' in openaiOptions || 'height' in openaiOptions) {
          const dims = openaiOptions as { width?: unknown; height?: unknown };
          delete dims.width;
          delete dims.height;
          parameterWarnings.push(`Custom width/height not supported by ${modelName}, using standard sizes`);
        }
      } else {
        // For other OpenAI models (legacy support)
        openaiOptions.response_format = 'url';

        if (background) {
          parameterWarnings.push(
            `Background parameter ('${background}') is only supported by gpt-image models and was removed`
          );
        }

        if (output_format) {
          parameterWarnings.push(
            `Output format parameter ('${output_format}') is only supported by gpt-image models and was removed`
          );
        }

        if (openaiOptions.quality && !['standard', 'hd'].includes(openaiOptions.quality)) {
          const originalQuality = openaiOptions.quality;
          openaiOptions.quality = 'standard';
          parameterWarnings.push(
            `Quality '${originalQuality}' is not supported by legacy models, changed to 'standard'`
          );
        }

        if (openaiOptions.size && !isSupportedImageSize(openaiOptions.model, openaiOptions.size)) {
          const originalSize = openaiOptions.size;
          openaiOptions.size = fallbackImageSize(openaiOptions.model);
          parameterWarnings.push(
            `Size '${originalSize}' is not supported by legacy models, changed to '${openaiOptions.size}'`
          );
        }
      }

      if (parameterWarnings.length > 0) {
        Logger.globalInstance.debug(`[DEBUG] ⚠️ ${modelName} parameter adjustments:`, parameterWarnings);
        // These warnings could be sent to the client via WebSocket for user notification
      }

      // Map seed parameter if provided (OpenAI uses 'seed' directly)
      if (bflSeed !== null && bflSeed !== undefined) {
        (openaiOptions as { seed?: number }).seed = bflSeed;
      }

      let images: string[] = [];
      let result;
      let usageMethod: IImageProviderUsage['method'] = 'generate';
      let usageModel = openaiOptions.model ?? undefined;

      if (imagePrompt) {
        const imageFile = await this.toImageFile(imagePrompt, 'image', options.model, trustConfiguredStorageOrigin);

        // GPT-Image models use the edit endpoint for image-to-image generation
        if (isGPTImageModel(options.model)) {
          // IMPORTANT: Edit endpoint supports gpt-image-1, gpt-image-1.5, gpt-image-1-mini, and dall-e-2
          // NOTE: DALL-E 3 does NOT support image editing at all
          const editModel = options.model || ImageModels.GPT_IMAGE_2;

          // quality/size are already validated for this model above (same block that
          // handles the text-to-image branch); forward them, plus n, because generate()'s
          // credit reservation is per requested image at the requested tier (validateUserCredits
          // charges usdCost * n) - dropping any of the three bills for output OpenAI is
          // never asked to produce. (edit() below has its own, narrower n handling - see its
          // own comment - this invariant does not extend to that method.) The background/output_format
          // alpha controls are resolved above alongside the other gpt-image parameter validation.
          const editQuality = toGptImageQuality(openaiOptions.quality, editModel);
          const editSize = isSupportedImageSize(editModel, openaiOptions.size) ? openaiOptions.size : undefined;

          // Style anchors follow the primary image; a mask (not sent on this path) would
          // bind to element 0, so the primary must stay first.
          const imageFiles = [
            imageFile,
            ...(await this.toReferenceImageFiles(referenceImages, editModel, trustConfiguredStorageOrigin)),
          ];

          this.logger.log('OpenAI image generation request (edit endpoint, image-to-image):', {
            model: editModel,
            prompt: truncatePromptForLog(prompt),
            quality: editQuality,
            size: editSize,
            n: openaiOptions.n,
            referenceImageCount: imageFiles.length - 1,
            ...gptImageOutputOptions,
          });
          usageMethod = 'edit';
          usageModel = editModel;
          result = await openai.images.edit({
            model: editModel,
            image: imageFiles,
            prompt,
            ...(editQuality ? { quality: toSdkQuality(editQuality) } : {}),
            ...(editSize ? { size: editSize } : {}),
            ...(openaiOptions.n ? { n: openaiOptions.n } : {}),
            ...gptImageOutputOptions,
          });
        } else {
          // Legacy models (DALL-E 2) use the variation endpoint, which takes exactly one
          // image - reference anchors have nowhere to go, so say so rather than silently
          // rendering from the primary alone.
          if (referenceImages?.length) {
            Logger.globalInstance.debug(`[DEBUG] Reference images are not supported by ${modelName} and were removed`);
          }

          const { style, quality, model, ...opts } = openaiOptions; // Remove unsupported params for variations
          // Unmatched stays undefined so the size is omitted and OpenAI applies its own default.
          const variationSize = IMAGE_SIZE_CONSTRAINTS.DALL_E_2.sizes.find(s => s === openaiOptions.size);

          this.logger.log('OpenAI image generation request (variation endpoint):', { ...opts, size: variationSize });
          usageMethod = 'variation';
          usageModel = undefined;
          result = await openai.images.createVariation({
            ...opts,
            image: imageFile,
            size: variationSize,
          });
        }
      } else {
        this.logger.log('OpenAI image generation request:', { prompt: truncatePromptForLog(prompt), ...openaiOptions });
        const { quality: generateQuality, ...generateOptions } = openaiOptions;
        result = await openai.images.generate({
          prompt,
          ...generateOptions,
          // Already mapped for GPT-Image above; the cast is only the SDK-union gap (see toSdkQuality).
          ...(generateQuality ? { quality: generateQuality as ImageGenerateParams['quality'] } : {}),
          ...gptImageOutputOptions,
        });
      }

      this.observeUsage(result, usageMethod, usageModel, openai);
      images = this.imageResponseToUrl(result);

      return images;
    } catch (error) {
      // Before any error-level log: those forward to the Slack alert channel, and a content-policy
      // block is the user's prompt being refused, not an incident.
      if (error instanceof OpenAI.APIError) {
        const moderationError = buildModerationBlockedError(error);
        if (moderationError) {
          this.logModerationBlocked(options.model, error, moderationError);
          throw moderationError;
        }
        const inputRejectedError = buildInputRejectedError(error);
        if (inputRejectedError) throw inputRejectedError;
      }

      Logger.globalInstance.error('[DEBUG] Error in OpenAI image generation:', {
        model: options.model,
        // Flat strings only: the Slack alert renders each field with `${value}`, so a nested
        // error object showed up as `[object Object]` (notificationDeduplicator.ts).
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
        requestId: error instanceof OpenAI.APIError ? error.requestID : undefined,
      });

      if (error instanceof OpenAI.APIError) {
        Logger.globalInstance.error('[DEBUG] OpenAI API error details:', apiErrorLogFields(error));

        // Surface billing/auth/rate-limit failures with an actionable message instead of the raw
        // "Request failed with status code 402" the SDK throws. GPT Image models in particular
        // require the OpenAI organization to be verified and to have active billing/quota.
        if (error.status === 402) {
          throw new Error(
            `OpenAI image generation requires payment or verification (402). Ensure the OpenAI account has active billing/quota and that the organization is verified for GPT Image models, or pick a different image model (e.g. Flux Pro).`,
            { cause: error }
          );
        }
        if (error.status === 401 || error.status === 403) {
          throw new Error(
            `OpenAI API access denied (${error.status}). The OpenAI API key may be missing, invalid, or lack access to this image model.`,
            { cause: error }
          );
        }
        if (error.status === 429) {
          throw new Error(`OpenAI API rate limit exceeded (429). Please wait a moment and try again.`, {
            cause: error,
          });
        }
      }

      throw error instanceof Error ? error : new Error('OpenAI image generation error: Unknown error');
    }
  }

  /**
   * Warn level keeps it out of the Slack alert channel. No prompt is logged; the provider's message/type/param
   * are kept so an unspecified 400 that is not really a policy block can still be diagnosed.
   */
  private logModerationBlocked(
    model: string | null | undefined,
    error: InstanceType<typeof OpenAI.APIError>,
    moderationError: ImageModerationBlockedError
  ): void {
    this.logger.warn('OpenAI image request blocked by content policy:', {
      model,
      status: error.status,
      code: error.code,
      type: error.type,
      param: error.param,
      message: error.message,
      matchedBy:
        typeof error.code === 'string' && CONTENT_POLICY_ERROR_CODES.includes(error.code) ? 'code' : 'unspecified400',
      requestId: moderationError.requestId,
    });
  }

  private imageResponseToUrl(response: OpenAI.Images.ImagesResponse): string[] {
    // The container is only reported on the envelope, so read it here rather than
    // labelling every base64 payload image/png - a webp or jpeg render would otherwise
    // reach storage with a data URL that contradicts its own bytes.
    const mimeType = `image/${response?.output_format ?? 'png'}`;
    return (response?.data ?? []).map(imageData => {
      // GPT-Image-1 returns b64_json instead of url
      if (imageData.b64_json) {
        // Convert base64 to data URL for processing
        return `data:${mimeType};base64,${imageData.b64_json}`;
      }

      // GPT-Image-1 and other OpenAI models return url
      if (imageData.url) {
        return imageData.url;
      }

      throw new Error(`Image response contains neither url nor b64_json: ${JSON.stringify(Object.keys(imageData))}`);
    });
  }

  async edit(
    image: string,
    prompt: string,
    {
      mask = null,
      model = ImageModels.GPT_IMAGE_2,
      n = 1,
      quality,
      size,
      response_format = 'url',
      user,
      background,
      output_format,
      referenceImages,
      trustConfiguredStorageOrigin = false,
    }: ImageEditOptions
  ): Promise<ImageEditResponse> {
    try {
      const openai = new OpenAI({ apiKey: this.apiKey, ...OPENAI_IMAGE_CLIENT_OPTS });

      // IMPORTANT: The edit endpoint supports gpt-image-1, gpt-image-1.5, gpt-image-1-mini, and dall-e-2
      // NOTE: DALL-E 3 does NOT support image editing at all. Use GPT-Image models for editing.
      // @see https://platform.openai.com/docs/guides/image-generation#edit-images
      let editModel = model;
      if (!isGPTImageModel(model) && model !== ImageModels.DALL_E_2) {
        Logger.globalInstance.debug(`[DEBUG] Edit endpoint doesn't support ${model}, defaulting to gpt-image-2`);
        editModel = ImageModels.GPT_IMAGE_2;
      }

      // Convert base64 image strings to File objects
      const cleanImageBase64 = image.replace(/^data:image\/(png|jpeg|jpg|webp);base64,/, '');
      const imageFile = await this.toUploadFile(Buffer.from(cleanImageBase64, 'base64'), 'image', editModel, {
        pngOnly: Boolean(mask),
      });

      let maskFile: File | undefined;
      if (mask) {
        const cleanMaskBase64 = mask.replace(/^data:image\/(png|jpeg|jpg);base64,/, '');
        const maskBuffer = Buffer.from(cleanMaskBase64, 'base64');
        // Ensure mask is PNG and under size limit using serverless image processor
        if (!this.imageProcessorLambdaName) {
          throw new Error(
            'ImageProcessor Lambda name is required for image processing. Please provide it when creating the image service.'
          );
        }
        const pngMaskBuffer = await invokeImageProcessor(maskBuffer, this.imageProcessorLambdaName, 4);
        maskFile = new File([pngMaskBuffer], 'mask.png', { type: 'image/png' });
      }

      // Anchors trail the edit source. OpenAI binds the mask to element 0, so `imageFile`
      // has to stay first or an inpainting request would mask a style reference instead.
      // Gated on the model that will actually receive them: dall-e-2's edit endpoint takes a
      // single image, and each anchor costs at least a download, so
      // fetching them for a model that cannot use them is pure latency.
      const editModelCarriesReferences = isGPTImageModel(editModel);
      if (referenceImages?.length && !editModelCarriesReferences) {
        Logger.globalInstance.debug(`[DEBUG] Reference images are not supported by ${editModel} and were removed`);
      }
      const referenceImageFiles = editModelCarriesReferences
        ? await this.toReferenceImageFiles(referenceImages, editModel, trustConfiguredStorageOrigin)
        : [];

      const editWarnings: string[] = [];
      const gptImageOutputOptions = resolveGptImageOutputOptions(background, output_format, editWarnings, editModel);
      if (editWarnings.length > 0) {
        Logger.globalInstance.debug(`[DEBUG] ⚠️ ${editModel} parameter adjustments:`, editWarnings);
      }

      // Gates `size` on both arms of the request below, each against its own tier: a GPT-Image
      // tier accepts only its own sizes - a dall-e-2 size (e.g. 256x256/512x512) or an
      // out-of-range resolution is a 400 from OpenAI - while gpt-image-2 additionally takes any
      // custom WIDTHxHEIGHT meeting its constraints, so this must not be a flat preset check.
      // dall-e-2 accepts only 256x256/512x512/1024x1024. An unsupported or absent size is
      // omitted so OpenAI's own default sizing applies rather than the request 400-ing.
      // The background/output_format alpha controls are resolved above via gptImageOutputOptions.
      const forwardSize = isSupportedImageSize(editModel, size);
      // Callers bill against the requested tier before getting here, so it has to reach
      // OpenAI; an unmappable value is dropped rather than 400-ing the whole request.
      const editQuality = toGptImageQuality(quality, editModel);

      this.logger.log('OpenAI image edit request:', {
        model: editModel,
        prompt: truncatePromptForLog(prompt),
        hasMask: !!maskFile,
        // What the caller asked for, not what renders: this path always returns one image.
        requestedN: n,
        size,
        quality: editQuality,
        referenceImageCount: referenceImageFiles.length,
        response_format,
      });

      const response = await openai.images.edit(
        isGPTImageModel(editModel)
          ? {
              model: editModel,
              image: [imageFile, ...referenceImageFiles],
              prompt,
              ...(forwardSize ? { size } : {}),
              ...(maskFile ? { mask: maskFile } : {}),
              ...(editQuality ? { quality: toSdkQuality(editQuality) } : {}),
              ...gptImageOutputOptions,
            }
          : // dall-e-2 supports: model, image (single), prompt, mask, n, size, response_format, user
            {
              model: editModel as 'dall-e-2',
              image: imageFile,
              prompt,
              mask: maskFile,
              // Pinned, not forwarded from `n`: only data[0] is returned below, so asking
              // OpenAI for more renders images we pay for and then discard.
              n: 1,
              // forwardSize has already measured this against DALL_E_2.sizes, which is exactly
              // the SDK's own union for this arm - so the cast narrows rather than widens.
              ...(forwardSize ? { size: size as '256x256' | '512x512' | '1024x1024' } : {}),
              response_format,
              user: toProviderEndUserId(user),
            }
      );

      this.observeUsage(response, 'edit', editModel, openai);

      // Return the first image URL or base64
      if (response.data && response.data.length > 0) {
        const result = response.data[0];
        // Check what the response actually contains, not what we requested
        // gpt-image-1 returns b64_json by default, dall-e-2 returns based on response_format
        const dataUrl = result.b64_json
          ? `data:image/${response.output_format ?? 'png'};base64,${result.b64_json}`
          : result.url;

        if (!dataUrl) {
          throw new Error(`Image response contains neither url nor b64_json: ${JSON.stringify(Object.keys(result))}`);
        }

        return { type: 'success' as const, dataUrl };
      }

      throw new Error('No image was generated');
    } catch (error) {
      if (error instanceof OpenAI.APIError) {
        // Same guidance as generate(), checked before the error-level log for the same reason.
        const moderationError = buildModerationBlockedError(error);
        if (moderationError) {
          this.logModerationBlocked(model, error, moderationError);
          throw moderationError;
        }
        const inputRejectedError = buildInputRejectedError(error);
        if (inputRejectedError) throw inputRejectedError;

        Logger.globalInstance.error('[DEBUG] OpenAI API error details:', {
          model,
          ...apiErrorLogFields(error),
        });
      }
      throw error instanceof Error ? error : new Error('OpenAI image edit error: Unknown error');
    }
  }
}
