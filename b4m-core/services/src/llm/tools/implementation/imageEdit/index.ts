import { createToolModelAdmission } from '../../helpers/modelAdmission';
import { toolModelRefusal } from '../../helpers/toolModelRefusal';
import { isApiKeyCall } from '../../helpers/toolAccessContext';
import { Logger } from '@bike4mind/observability';
import { ToolContext, ToolDefinition } from '../../base/types';
import type { ImageToolCostInput, ImageToolFinishData } from '../../imageToolBilling';
import { isObjectIdShaped } from '../../base/objectId';
import { URL_NOT_IN_CONVERSATION_MESSAGE } from '../../base/urlProvenance';
import { resolveAttachmentLakeAccess } from '../../base/resolveAttachmentLakeAccess';
import { resolveOwnedGeneratedImageUrl } from '../../base/resolveOwnedGeneratedImage';
import {
  ApiKeyType,
  ImageModels,
  BFL_SAFETY_TOLERANCE,
  GenerateImageToolCall,
  isImageServeable,
  isBflImageModel,
  isGeminiImageModel,
  supportsTransparentBackgroundByCatalog,
  transparentBackgroundUnsupportedMessage,
  supportsImageEdit,
  EDIT_SUPPORTED_IMAGE_MODELS,
  IMAGES_PER_EDIT_REQUEST,
  toNonWebpOutputFormat,
  type ImageOutputFormat,
  type OpenAIImageBackground,
  type GeneratedAssetLineageEntry,
  resolveLegacyImageModel,
  ExpectedToolError,
} from '@bike4mind/common';
import {
  OpenAIImageService,
  BFLImageService,
  GeminiImageService,
  getSettingsMap,
  getSettingsValue,
  downloadImageAsBuffer,
} from '@bike4mind/utils';
import { RekognitionImageModerationService } from '@bike4mind/utils/imageModeration';
import { getEffectiveApiKey } from '../../../../apiKeyService';
import axios from 'axios';
import { fileTypeFromBuffer } from 'file-type';
import { ExpectedImageGenerationError, NotFoundError, logImageGenerationFailure } from '@bike4mind/utils';
import { moderateImageOrThrow } from '../../../imageModerationGate';
import { PRICEABLE_IMAGE_SIZES } from '../../../imageCostCalculator/OpenAIImageCostCalculator';
import { recordGeneratedImages } from '../../../recordGeneratedImages';
import { reportFeatureUsed } from '../../../reportFeatureUsed';
import { saveGeneratedAssetFromTool } from '../../helpers/persistGeneratedFile';
import {
  buildEditJobRequest,
  createImageJobsForTool,
  imageSelectionOf,
  isImageJobToolConfig,
  reportImageJobs,
} from '../imageGeneration/imageJobTool';
import type { CreateImageJobsErrorCode } from '../../../../imageJobs/types';

// A refused input the in-process edit can still take: a file the caller can open but does not own, or a format
// the job path refuses.
const IN_PROCESS_EDIT_FALLBACK_CODES: ReadonlySet<string> = new Set<CreateImageJobsErrorCode>([
  'input_image_not_found',
  'unsupported_input_image',
]);

async function imageUrlToBase64(imageUrl: string, trustConfiguredStorageOrigin = false): Promise<string> {
  try {
    // `downloadImageAsBuffer` handles data URLs and SSRF-guards http(s) ones; the LLM picks this
    // URL, so it is caller-influenced. `trustConfiguredStorageOrigin` must only be true for a URL
    // this module just minted via `getSignedUrl` - see `resolveImageInputUrl`.
    const buffer = await downloadImageAsBuffer(imageUrl, { trustConfiguredStorageOrigin });
    return buffer.toString('base64');
  } catch (error) {
    // If URL fails (expired, inaccessible, etc.), throw a more helpful error
    if (axios.isAxiosError(error)) {
      if (error.response?.status === 403 || error.response?.status === 404) {
        throw new Error(
          `Image URL is expired or inaccessible. Please use a file ID from the workbench or a recently generated image URL. Original error: ${error.message}`
        );
      }
      throw new Error(`Failed to download image from URL: ${error.message}`);
    }
    throw error;
  }
}

// Carries whether `url` was just minted by this module from `getSignedUrl` (trusted storage
// provenance) versus a literal caller-supplied string or an unsigned `fabFile.fileUrl` fallback
// (untrusted) - see `resolveImageInputUrl`.
export interface ResolvedImageUrl {
  url: string;
  /** Set when the input resolved through a FabFile; a generated-bucket key or a literal URL has none. */
  fabFileId?: string;
  trustConfiguredStorageOrigin: boolean;
}

// Exported for testability (mirrors `processAndStoreImage` below) - the serveability
// guard below is otherwise only reachable through the full `edit_image` toolFn, which
// requires mocking an entire provider edit call.
export async function getImageFromFileId(fileId: string, context: ToolContext): Promise<ResolvedImageUrl> {
  if (!isObjectIdShaped(fileId)) {
    throw new Error(
      `Invalid file ID "${fileId}". Expected a MongoDB ObjectId (24-character hex string), not a filename. Please provide the file ID from the workbench, or use a full URL (https://...) to reference the image.`
    );
  }

  // Access-scoped so the edit_image tool cannot sign and hand back a file the caller
  // cannot access. Same NotFoundError shape for missing vs. not-yours so a probe can't
  // tell them apart (owner/share/group/global-read, plus the caller's lake arms so a
  // lake-only image the workbench admitted is not falsely denied here).
  const lakeAccess = await resolveAttachmentLakeAccess(context);
  const accessible = await context.db.fabfiles?.findAccessibleInIds(
    [fileId],
    {
      userId: context.userId,
      userGroups: context.user?.groups ?? undefined,
    },
    lakeAccess
  );
  const fabFile = accessible?.[0];
  if (!fabFile) {
    throw new NotFoundError(`File with ID ${fileId} not found`);
  }

  if (!fabFile.mimeType?.startsWith('image/')) {
    throw new Error(`File ${fileId} is not an image`);
  }

  // Refuse to hand out a held/blocked image's URL to the edit_image tool.
  if (!isImageServeable(fabFile)) {
    throw new Error('This image is not available.');
  }

  if (fabFile.filePath) {
    const signedUrl = await context.storage.getSignedUrl(fabFile.filePath);
    // Freshly minted from `getSignedUrl` - trusted provenance for the self-host storage exemption.
    return { url: signedUrl, fabFileId: fabFile.id ?? fileId, trustConfiguredStorageOrigin: true };
  }

  throw new Error(`File ${fileId} has no accessible URL`);
}

/**
 * Resolve a generated-image storage key (the bare key persisted in
 * `quest.images`, e.g. "86cdc650-....jpg") to a downloadable URL.
 *
 * image_generation / edit_image upload their output to `imageGenerateStorage`
 * and persist only the bare key - no fabFile record is created - so a generated
 * image is NOT addressable as a fabFile ObjectId. Resolving it against the image
 * bucket is what lets a follow-up edit ("make it cartoonish") target a
 * previously generated image. The model learns these keys from the "Recently
 * generated images" system note assembled in ChatCompletionProcess. Only the caller's own
 * generated images resolve - see resolveOwnedGeneratedImageUrl.
 */
async function getGeneratedImageUrl(storageKey: string, context: ToolContext): Promise<ResolvedImageUrl> {
  try {
    const url = await resolveOwnedGeneratedImageUrl(storageKey, context);
    // Freshly minted from `getSignedUrl` - trusted provenance for the self-host storage exemption.
    return { url, trustConfiguredStorageOrigin: true };
  } catch (error) {
    // A refusal is expected and stays quiet; any other failure (the DB, signing) is logged, never shown to the model.
    if (!(error instanceof NotFoundError)) {
      context.logger.error('[edit_image] Generated image resolution failed', error);
    }
    throw new Error(
      `Could not resolve generated image "${storageKey}". Use the exact id from the "Recently generated images" system note, a fabFile ID from "Available Files", or a full URL.`
    );
  }
}

/**
 * Resolve an image input (source or mask) to a downloadable URL. Accepts, in
 * priority order:
 *   - an http(s)/data URL - passed straight through
 *   - a fabFile ObjectId (24-char hex) - an uploaded image from "Available Files"
 *   - otherwise a generated-image storage key (the bare key in quest.images,
 *     e.g. "86cdc650-....jpg") - resolved against the image bucket
 * Source and mask share this so a generated-image key works for either.
 */
async function resolveImageInputUrl(input: string, context: ToolContext): Promise<ResolvedImageUrl> {
  if (input.startsWith('http://') || input.startsWith('https://') || input.startsWith('data:')) {
    if (!input.startsWith('data:') && context.urlProvenance && !context.urlProvenance.allows(input)) {
      throw new ExpectedToolError(URL_NOT_IN_CONVERSATION_MESSAGE);
    }
    // A literal caller-supplied URL - never trusted, even if it happens to share the
    // configured storage origin.
    return { url: input, trustConfiguredStorageOrigin: false };
  }
  if (isObjectIdShaped(input)) {
    return getImageFromFileId(input, context);
  }
  return getGeneratedImageUrl(input, context);
}

/**
 * The agent-tool edit_image path bypassed the moderation gate that
 * ImageEdit.process() (queue handler) already runs before upload. This wrapper closes that
 * hole for the tool path using the SAME shared gate (`moderateImageOrThrow`).
 *
 * `RekognitionImageModerationService` is constructed INLINE here (not injected via
 * ToolContext) so no app-side ToolContext builder can omit the DI and silently reopen the
 * hole - the block is unconditional for every caller of this tool, regardless of wiring.
 */
async function moderateToolImage(
  context: ToolContext,
  buffer: Buffer,
  mimeType: string,
  model: string,
  provider: string
): Promise<void> {
  const settings = await getSettingsMap(context.db);
  await moderateImageOrThrow({
    service: new RekognitionImageModerationService(context.logger),
    // `?? true`: fail toward moderation-ON, mirroring the queue-handler call sites
    // (ImageGeneration.ts / ImageEdit.ts) - for a legal-safety control the safe default is enabled.
    enabled: getSettingsValue('ImageModerationEnabled', settings) ?? true,
    incidents: context.db.imageModerationIncidents,
    buffer,
    mimeType,
    incidentMeta: {
      userId: context.userId,
      sessionId: context.sessionId,
      provider,
      model,
      surface: 'edit',
    },
    logger: context.logger,
  });
}

/**
 * `model` is the one the moderation incident records (see the provider note in the tool body); `modelId` is the
 * model that rendered the image, recorded as its provenance in the user's files.
 */
export async function processAndStoreImage(
  imageUrl: string,
  context: ToolContext,
  {
    model,
    provider,
    prompt,
    modelId,
    request,
    derivedFrom,
  }: {
    model: string;
    provider: string;
    prompt: string;
    modelId: string;
    request?: Record<string, unknown>;
    derivedFrom?: GeneratedAssetLineageEntry[];
  }
): Promise<string> {
  const buffer = await downloadImageAsBuffer(imageUrl);
  const fileType = await fileTypeFromBuffer(buffer);
  // Same fallback as the image_generation tool: never store a `${uuid}.undefined` key.
  const filename = `${crypto.randomUUID()}.${fileType?.ext ?? 'png'}`;
  const mimeType = fileType?.mime ?? 'image/png';

  // Block moderated content BEFORE upload - see moderateToolImage doc comment.
  await moderateToolImage(context, buffer, mimeType, model, provider);

  const path = await context.imageGenerateStorage.upload(buffer, filename, {});

  // A failed save resolves with a reason rather than throwing, so it never blocks the edited image.
  await saveGeneratedAssetFromTool(context, {
    bytes: buffer,
    contentType: mimeType,
    generation: {
      generator: 'image',
      provider,
      modelId,
      jobId: crypto.randomUUID(),
      prompt,
      ...(request && { request }),
    },
    ...(derivedFrom?.length && { derivedFrom }),
    generatedOutputKey: path,
  });

  return path;
}

/**
 * Generate a full-coverage white mask for an image using sharp.
 * This creates a mask where all areas are marked for editing (all white pixels).
 * Works in Lambda/serverless environments unlike canvas which requires native compilation.
 *
 * Uses dynamic import to avoid bundling sharp into Lambda functions that don't need it.
 *
 * @param imageBuffer - The source image buffer to match dimensions
 * @returns Base64 encoded PNG mask image (all white)
 */
async function generateFullMask(imageBuffer: Buffer): Promise<string> {
  // Dynamic import to avoid bundling sharp into all Lambda functions
  const sharp = (await import('sharp')).default;

  const metadata = await sharp(imageBuffer).metadata();
  const width = metadata.width!;
  const height = metadata.height!;

  // Create a white mask (all 255 values = full white = edit entire image)
  // RGBA format: [R, G, B, A] where 255 = white/opaque
  const maskData = Buffer.alloc(width * height * 4);
  for (let i = 0; i < maskData.length; i++) {
    maskData[i] = 255; // Fill with white
  }

  const maskBuffer = await sharp(maskData, {
    raw: {
      width,
      height,
      channels: 4,
    },
  })
    .png()
    .toBuffer();

  return maskBuffer.toString('base64');
}

async function updateQuestAndReturnMarkdown(
  storedImagePath: string,
  costInput: ImageToolCostInput,
  context: ToolContext
): Promise<string> {
  // onFinish is where both credit rails bill, so only a delivered edit is charged.
  const finishData: ImageToolFinishData = { ...costInput, paths: [storedImagePath] };
  await context.onFinish?.('edit_image', finishData);

  // Update the quest's images array
  await context.statusUpdate({ images: [storedImagePath] });
  reportFeatureUsed(context, 'image_edit');
  await recordGeneratedImages(context.db.sessions, context.sessionId, 1, context.logger);
  return 'Successfully edited image';
}

export const imageEditTool: ToolDefinition = {
  name: 'edit_image',
  implementation: (context, config: unknown) => ({
    toolFn: async val => {
      // Get imageConfig from config (shared with image_generation tool)
      const imageConfig: GenerateImageToolCall | undefined = imageSelectionOf(config);

      const {
        image: toolImage,
        prompt,
        mask: toolMask,
        size: toolSize,
        safety_tolerance: toolSafetyTolerance,
        steps: toolSteps,
        guidance: toolGuidance,
        background: toolBackground,
        output_format: toolOutputFormat,
      } = val as {
        image: string; // URL or file ID
        prompt: string;
        mask?: string; // Optional URL or file ID
        size?: string;
        safety_tolerance?: number;
        steps?: number; // BFL-specific, not in imageConfig
        guidance?: number; // BFL-specific, not in imageConfig
        background?: OpenAIImageBackground;
        output_format?: ImageOutputFormat;
      };

      if (!toolImage) {
        return 'Error: Image is required for editing';
      }

      if (!prompt) {
        return 'Error: Prompt is required for editing';
      }

      // A job reads its inputs as the caller's own files, so only file ids take this path. A URL or a generated
      // image key (older turns) still edits in-process, and so does an input IN_PROCESS_EDIT_FALLBACK_CODES covers.
      if (isImageJobToolConfig(config) && isObjectIdShaped(toolImage) && (!toolMask || isObjectIdShaped(toolMask))) {
        const request = buildEditJobRequest(
          imageConfig,
          prompt,
          { image: toolImage, ...(toolMask && { mask: toolMask }) },
          { size: toolSize, background: toolBackground, outputFormat: toolOutputFormat }
        );
        // Billing is the job's own credit hold, so this path never calls context.onStart/onFinish.
        const result = await createImageJobsForTool(context, config, 'edit_image', request, 1);
        if (typeof result === 'string') return result;
        if (result.ok || !IN_PROCESS_EDIT_FALLBACK_CODES.has(result.code)) {
          return reportImageJobs(context, config, 'Image edit', result);
        }
      }

      // Use imageConfig settings as defaults, allow tool call to override
      // IMPORTANT: The edit endpoint supports gpt-image-1, gpt-image-1.5, gpt-image-1-mini, and dall-e-2
      // NOTE: DALL-E 3 does NOT support image editing at all. Use GPT-Image models for editing.
      // @see https://platform.openai.com/docs/guides/image-generation#edit-images

      // Determine edit model from imageConfig, with smart fallbacks.
      // `generationModel` is only the starting point for that fallback and the model
      // recorded on a moderation incident; billing and dispatch both use `editModel`.
      const generationModel = imageConfig?.model || ImageModels.GPT_IMAGE_1_5;
      let editModel = resolveLegacyImageModel(imageConfig?.editModel) as ImageModels | undefined;

      if (!editModel) {
        // Fallback logic based on generation model provider
        const isGenBFLModel = isBflImageModel(generationModel);
        const isGenGeminiModel = isGeminiImageModel(generationModel);

        if (isGenBFLModel) {
          editModel = ImageModels.FLUX_PRO_FILL; // BFL requires FLUX_PRO_FILL for mask editing
        } else if (isGenGeminiModel) {
          editModel = generationModel as ImageModels; // Gemini models support editing directly
        } else {
          // OpenAI or fallback
          editModel = ImageModels.GPT_IMAGE_1_5; // Default OpenAI edit model (no mask required)
        }
        Logger.globalInstance.debug(
          `[DEBUG] No edit model specified, using fallback: ${editModel} (based on generation model: ${generationModel})`
        );
      }

      // Validate that the edit model supports editing
      if (!supportsImageEdit(editModel)) {
        return `Error: Model ${editModel} does not support image editing. Supported models for editing: ${EDIT_SUPPORTED_IMAGE_MODELS.join(', ')}.

Please select a supported edit model in your image settings modal.`;
      }

      const size = imageConfig?.size || toolSize;
      const safety_tolerance = imageConfig?.safety_tolerance || toolSafetyTolerance;
      const output_format = toolOutputFormat ?? imageConfig?.output_format ?? 'png';
      const background = toolBackground ?? imageConfig?.background;
      if (background === 'transparent' && !supportsTransparentBackgroundByCatalog(editModel)) {
        return `Error: ${transparentBackgroundUnsupportedMessage(editModel)}`;
      }
      const refusal = await toolModelRefusal(
        context,
        await createToolModelAdmission(context),
        editModel,
        'edit_image',
        { feature: 'image', viaApiKey: isApiKeyCall(context) }
      );
      if (refusal) return refusal;

      // BFL and Gemini reject webp; only the OpenAI branch below sends the raw value.
      const nonWebpOutputFormat = toNonWebpOutputFormat(output_format);
      const prompt_upsampling = imageConfig?.prompt_upsampling ?? false;
      const seed = imageConfig?.seed;
      // BFL-specific parameters (not in imageConfig, use defaults or tool call override)
      const steps = toolSteps || 50;
      const guidance = toolGuidance || 60;

      // Determine which service to use based on the EDIT model (not generation model)
      const isBFLModel = isBflImageModel(editModel);
      const isGeminiModel = isGeminiImageModel(editModel);
      // Real provider for the moderation incident audit record - more accurate
      // than a generic lookup since the branch below already knows which backend is used.
      // NOTE: this is the EDIT provider, while the `model` recorded alongside it is
      // `generationModel`, so an incident can pair a provider and a model from different
      // vendors. Left as-is deliberately - which of the two an incident should name is a
      // separate question from billing, and is not settled here.
      const provider = isBFLModel ? 'bfl' : isGeminiModel ? 'gemini' : 'openai';

      // Resolve the source and mask (URL, fabFile ObjectId, or generated-image key).
      const sourceImage = await resolveImageInputUrl(toolImage, context);
      const maskImage = toolMask ? await resolveImageInputUrl(toolMask, context) : null;

      // Tool arguments only: no URLs, no data, and the mask is recorded as lineage rather than a request field.
      const request = {
        model: editModel,
        prompt,
        ...(size && { size }),
        ...(imageConfig?.quality && { quality: imageConfig.quality }),
        ...(safety_tolerance !== undefined && { safety_tolerance }),
        prompt_upsampling,
        ...(seed != null && { seed }),
        output_format,
        ...(background && { background }),
        ...(isBFLModel && { steps, guidance }),
      };
      const derivedFrom: GeneratedAssetLineageEntry[] = [
        ...(sourceImage.fabFileId ? [{ fileId: sourceImage.fabFileId, role: 'edit_source' as const }] : []),
        ...(maskImage?.fabFileId ? [{ fileId: maskImage.fabFileId, role: 'mask' as const }] : []),
      ];

      // Bills `editModel`, NOT the configured generation model: `editModel` is what the render
      // below actually dispatches to (and what BFL/Gemini/OpenAI charges us for), and the two
      // diverge whenever imageConfig.editModel is unset and the fallback above picks a default.
      // Same billed-model-vs-rendered-model invariant the queue path holds in ImageEdit.ts.
      const costInput: ImageToolCostInput = {
        model: editModel,
        // The count both credit rails bill off (ToolBuilder.settleImageCredits for classic chat,
        // estimateGeneratedMediaUsd for agent mode). It has to be what the edit below actually
        // renders, which is one image however many the model asked for; billing the request's n
        // charged for images that were never returned.
        n: IMAGES_PER_EDIT_REQUEST,
        size,
        quality: imageConfig?.quality,
      };
      // onStart only gates affordability; the charge waits for onFinish.
      await context.onStart?.('edit_image', { ...costInput, prompt });

      const sourceBase64Image = await imageUrlToBase64(sourceImage.url, sourceImage.trustConfiguredStorageOrigin);
      let maskBase64Image: string | null = null;
      if (maskImage) {
        maskBase64Image = await imageUrlToBase64(maskImage.url, maskImage.trustConfiguredStorageOrigin);
      }

      if (isBFLModel) {
        const apiKey = await getEffectiveApiKey(context.userId, { type: ApiKeyType.bfl }, { db: context.db });
        const service = new BFLImageService(apiKey!, context.logger, context.imageProcessorLambdaName);

        // Use the specified edit model (should be FLUX_PRO_FILL for BFL editing)
        let bflModel = editModel;

        // Validate BFL edit model - only FLUX_PRO_FILL supports mask-based editing
        if (bflModel !== ImageModels.FLUX_PRO_FILL) {
          Logger.globalInstance.warn(
            `[WARN] BFL edit model ${bflModel} does not support editing. Falling back to FLUX_PRO_FILL.`
          );
          bflModel = ImageModels.FLUX_PRO_FILL;
        }

        // BFL requires a mask - auto-generate if not provided
        if (!maskBase64Image) {
          const sourceBuffer = Buffer.from(sourceBase64Image, 'base64');
          maskBase64Image = await generateFullMask(sourceBuffer);
        }

        try {
          const editResponse = await service.edit(sourceBase64Image, prompt, {
            mask: maskBase64Image,
            model: bflModel,
            safety_tolerance: safety_tolerance ?? BFL_SAFETY_TOLERANCE.DEFAULT,
            prompt_upsampling,
            seed: seed ?? undefined,
            output_format: nonWebpOutputFormat ?? 'jpeg',
            steps,
            guidance,
          });

          if (editResponse.type === 'success') {
            const storedImagePath = await processAndStoreImage(editResponse.dataUrl, context, {
              model: generationModel,
              provider,
              prompt,
              modelId: bflModel,
              request,
              derivedFrom,
            });

            return updateQuestAndReturnMarkdown(storedImagePath, costInput, context);
          }
          // Handle clarification response (TypeScript knows it must be clarification after success check)
          return `Error: ${'question' in editResponse ? editResponse.question : 'Failed to edit image'}`;
        } catch (error) {
          logImageGenerationFailure(Logger.globalInstance, '[edit_image] BFL image editing failed:', error);
          if (error instanceof ExpectedImageGenerationError) {
            return `Error: ${error.message}`;
          }
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';

          if (axios.isAxiosError(error)) {
            const status = error.response?.status;
            const responseData = error.response?.data;

            if (status === 403) {
              return `Error: BFL API access denied (403). This usually means:
- Your BFL API key is not set, invalid, or expired
- Your BFL account lacks permissions for FLUX-PRO-FILL
- Your BFL API credits have run out

Please check your BFL API key in settings and ensure it is configured correctly.`;
            } else if (status === 429) {
              return `Error: BFL API rate limit exceeded (429). Please wait a moment and try again.`;
            } else if (status === 402) {
              return `Error: BFL API payment required (402). Please add credits to your BFL account.`;
            } else if (responseData?.error) {
              return `Error: BFL API error - ${responseData.error}`;
            }
          }

          return `Error: Failed to edit image with FLUX-PRO-FILL. ${errorMessage}. Please try a different edit model like GPT-Image-1.5 or Gemini.`;
        }
      } else if (isGeminiModel) {
        // Gemini model - does not support masks, uses natural language editing
        const apiKey = await getEffectiveApiKey(context.userId, { type: ApiKeyType.gemini }, { db: context.db });
        const service = new GeminiImageService(apiKey!, context.logger, context.imageProcessorLambdaName);

        // Convert base64 image to data URL format for Gemini
        const dataUrlImage = sourceBase64Image.startsWith('data:')
          ? sourceBase64Image
          : `data:image/png;base64,${sourceBase64Image}`;

        try {
          const editResponse = await service.edit(dataUrlImage, prompt, {
            aspect_ratio: imageConfig?.aspect_ratio,
            output_format: nonWebpOutputFormat ?? 'png',
            safety_tolerance: safety_tolerance,
            model: editModel, // Pass edit model to service
          });

          if (editResponse.type === 'success') {
            const storedImagePath = await processAndStoreImage(editResponse.dataUrl, context, {
              model: generationModel,
              provider,
              prompt,
              modelId: editModel,
              request,
              derivedFrom,
            });

            return updateQuestAndReturnMarkdown(storedImagePath, costInput, context);
          }
          // Handle clarification response (TypeScript knows it must be clarification after success check)
          return `Error: ${'question' in editResponse ? editResponse.question : 'Failed to edit image'}`;
        } catch (error) {
          logImageGenerationFailure(Logger.globalInstance, '[edit_image] Gemini image editing failed:', error);
          if (error instanceof ExpectedImageGenerationError) {
            return `Error: ${error.message}`;
          }
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';

          if (axios.isAxiosError(error)) {
            const status = error.response?.status;
            const responseData = error.response?.data;

            if (status === 403 || status === 401) {
              return `Error: Gemini API access denied (${status}). Your Gemini API key may be missing, invalid, or expired. Please check your Gemini API key in settings.`;
            } else if (status === 429) {
              return `Error: Gemini API rate limit exceeded (429). Please wait a moment and try again.`;
            } else if (responseData?.error) {
              return `Error: Gemini API error - ${JSON.stringify(responseData.error)}`;
            }
          }

          return `Error: Failed to edit image with Gemini. ${errorMessage}. Please try a different edit model like GPT-Image-1.5.`;
        }
      } else {
        // OpenAI model (default fallback)
        const apiKey = await getEffectiveApiKey(context.userId, { type: ApiKeyType.openai }, { db: context.db });
        const service = new OpenAIImageService(apiKey!, context.logger, context.imageProcessorLambdaName);

        try {
          const editResponse = await service.edit(sourceBase64Image, prompt, {
            mask: maskBase64Image,
            model: editModel, // Use the configured edit model
            size,
            quality: imageConfig?.quality,
            response_format: 'url',
            user: context.userId,
            background,
            output_format,
          });

          if (editResponse.type === 'success') {
            const storedImagePath = await processAndStoreImage(editResponse.dataUrl, context, {
              model: generationModel,
              provider,
              prompt,
              modelId: editModel,
              request,
              derivedFrom,
            });

            return updateQuestAndReturnMarkdown(storedImagePath, costInput, context);
          }
          // Handle clarification response (TypeScript knows it must be clarification after success check)
          return `Error: ${'question' in editResponse ? editResponse.question : 'Failed to edit image'}`;
        } catch (error) {
          logImageGenerationFailure(Logger.globalInstance, '[edit_image] OpenAI image editing failed:', error);
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';

          if (axios.isAxiosError(error)) {
            const status = error.response?.status;
            const responseData = error.response?.data;

            if (status === 403 || status === 401) {
              return `Error: OpenAI API access denied (${status}). Your OpenAI API key may be missing, invalid, or expired. Please check your OpenAI API key in settings.`;
            } else if (status === 429) {
              return `Error: OpenAI API rate limit exceeded (429). Please wait a moment and try again.`;
            } else if (status === 402) {
              return `Error: OpenAI API payment required (402). Please add credits to your OpenAI account.`;
            } else if (responseData?.error) {
              return `Error: OpenAI API error - ${responseData.error.message || JSON.stringify(responseData.error)}`;
            }
          }

          return `Error: Failed to edit image with OpenAI. ${errorMessage}. Please try again or use a different edit model.`;
        }
      }
    },
    toolSchema: {
      name: 'edit_image',
      description:
        'Edit an existing image based on a text prompt. Use this when the user wants to modify, change, edit, or transform an image — whether they uploaded/attached it OR it was generated earlier in this conversation (e.g. "make the previous image more cartoonish", "adjust the angle"). Supports removing backgrounds, changing colors, adding/removing objects, and other visual modifications.',
      parameters: {
        type: 'object',
        properties: {
          image: {
            type: 'string',
            description:
              'The image to edit. Provide one of: the exact id of a previously generated image from the "Recently generated images" system note (e.g. "86cdc650-43d2-416e-aca6-23ff4fe23081.jpg"); a fabFile ID of an uploaded image from the "Available Files" system message (e.g. "67abc123def456"); or a full http(s)/data URL.',
          },
          prompt: {
            type: 'string',
            description: 'The prompt describing how to edit the image',
          },
          mask: {
            type: 'string',
            description:
              'Optional mask image (URL, data URL, or file ID) to specify which areas to edit. Required for BFL models. Not supported by Gemini models.',
          },
          size: {
            type: 'string',
            // Only sizes the cost calculator can price, as in the image_generation tool: `size`
            // feeds the onStart credit hold above, and an unpriceable one bills the 1024x1024 row.
            description:
              "The size of the edited image (OpenAI only): '1024x1024' square, '1536x1024' landscape, or '1024x1536' portrait.",
            enum: [...PRICEABLE_IMAGE_SIZES],
          },
          safety_tolerance: {
            type: 'number',
            description: 'Safety tolerance level for BFL models (0 most strict, 6 least strict)',
            minimum: BFL_SAFETY_TOLERANCE.MIN,
            maximum: BFL_SAFETY_TOLERANCE.MAX,
          },
          steps: {
            type: 'number',
            description: 'Number of steps for BFL models (default: 50)',
          },
          guidance: {
            type: 'number',
            description: 'Guidance scale for BFL models (default: 60)',
          },
          background: {
            type: 'string',
            description:
              'Background handling. "transparent" gives a real alpha channel on gpt-image-1.x and gpt-image-2.5 (gpt-image-2 steps down to 1.5; other providers ignore it). Use for a cutout, sprite, icon, sticker or logo; needs output_format png or webp.',
            enum: ['transparent', 'opaque', 'auto'],
          },
          output_format: {
            type: 'string',
            description: 'Output container. "webp" is gpt-image only; other providers fall back to png.',
            enum: ['png', 'jpeg', 'webp'],
          },
        },
        additionalProperties: false,
        required: ['image', 'prompt'],
      },
    },
  }),
};
