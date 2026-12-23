import { getEffectiveLLMApiKeys, GetEffectiveApiKeyAdapters } from '../apiKeyService';
import {
  type IImageProviderUsage,
  GenerateImageIvokeParamsSchema,
  IChatHistoryItemDocument,
  IConnection,
  ISessionDocument,
  OpenAIImageGenerationInput,
  IUserDocument,
  LLMEventPayload,
  LLMEvents,
  ImageModels,
  BFLSafetyToleranceSchema,
  OPENAI_IMAGE_SIZES,
  IChatHistoryItemRepository,
  IUserRepository,
  PromptMeta,
  IFabFileDocument,
  type GeneratedAssetLineageEntry,
  IFabFileRepository,
  IAdminSettingsRepository,
  ModelInfo,
  IOrganizationRepository,
  ICreditTransactionRepository,
  IUsageEventRepository,
  CreditHolderType,
  type ApiKeyBillingOwnerType,
  PromptIntentSchema,
  ImageModerationIncident as ImageModerationIncidentInput,
  AttachmentLakeAccess,
  materializePromptMetaSession,
  PersistedSessionSummaryTrigger,
  type PersistedCreditHold,
  type ISpendFreezeRepository,
  type ModelBackend,
  type BFLImageModel,
} from '@bike4mind/common';
import {
  XAI_IMAGE_MODELS,
  isBflImageModel,
  takesBflInputImageList,
  supportsBflOutputFormat,
  getMaxReferenceImages,
  isGPTImageModel,
  supportsTransparentBackgroundByCatalog,
  transparentBackgroundUnsupportedMessage,
  isGeminiImageModel,
  isImageServeable,
  isKontextModel,
  MAX_REFERENCE_IMAGES,
  requiresImageInput,
  formatZodError,
  getQuestErrorCode,
  resolveImageDimensions,
  BFL_DIMENSION_BOUNDS,
  ImageOutputFormatSchema,
  toNonWebpOutputFormat,
  resolveGptImageGenerateSize,
  CompletionRunAttributionSchema,
  type CompletionRunAttribution,
} from '@bike4mind/common';
import {
  aiImageService,
  BadRequestError,
  ClientMessageSender,
  getSettingsMap,
  getSettingsValue,
  InternalServerError,
  isZodError,
  NotFoundError,
  OpenaiModerationsService,
  TiktokenTokenizer,
  usdToCredits,
  usdToCreditsStochastic,
  OpenAIImageService,
  BFLImageService,
  XAIImageService,
  GeminiImageService,
  ImageEditResponse,
  ImageInputRejectedError,
  logImageGenerationFailure,
  BaseStorage,
  getSettingsByNames,
  downloadImageAsBuffer,
} from '@bike4mind/utils';
import type { ImageModerationService } from '@bike4mind/utils/imageModeration';
import { getAvailableModels } from '@bike4mind/llm-adapters';
import { truncateImagePrompt } from './imagePromptTruncation';
import { Logger } from '@bike4mind/observability';
import { MongoAbility } from '@casl/ability';
import { fileTypeFromBuffer } from 'file-type';
import mongoose from 'mongoose';
import { z } from 'zod';
import { recordGeneratedImages } from './recordGeneratedImages';
import { saveGeneratedImage, type SaveGeneratedAssetFn } from './saveGeneratedImage';
import { resolveBilledImageQuality } from '../imageCost';
import { OpenAICostInput, OpenAIImageCostCalculator } from './imageCostCalculator/OpenAIImageCostCalculator';
import { FluxImageCostCalculator } from './imageCostCalculator/FluxImageCostCalculator';
import { GeminiImageCostCalculator } from './imageCostCalculator/GeminiImageCostCalculator';
import { CostInput } from './imageCostCalculator/types';
import type { ImageCreditHolds } from './imageCreditHolds';
import { assertSpendNotFrozen } from '../spendFreezeService/assertSpendNotFrozen';
import { assertKeyMonthlySpendWithinCap, type KeySpendMeterDb } from '../billing/keyMonthlySpendCap';
import { spendFreezeSubjectForHold } from '../spendFreezeService/spendFreezeSubjectForHold';
import { shouldSummarizeSession } from './ChatCompletionFeatures';
import { moderateImageOrThrow } from './imageModerationGate';
import { resolveModerationOpenaiKey } from './moderationOpenaiKey';
import { isSettledQuestStatus, startQuestHeartbeat } from './questHeartbeat';

/** BFL models with no output_format field (flux-3-image): BFL picks the format, so none is persisted. */
const bflPicksOutputFormat = (model: string): boolean => isBflImageModel(model) && !supportsBflOutputFormat(model);

export const ImageGenerationBodySchema = OpenAIImageGenerationInput.extend({
  sessionId: z.string(),
  questId: z.string(),
  userId: z.string(),
  prompt: z.string(),
  organizationId: z.string().nullable().optional(),
  safety_tolerance: BFLSafetyToleranceSchema,
  prompt_upsampling: z.boolean().prefault(false),
  seed: z.number().nullable().optional(),
  output_format: ImageOutputFormatSchema.nullable().prefault('png'),
  width: z.number().optional(),
  height: z.number().optional(),
  aspect_ratio: z.string().optional(),
  fabFileIds: z.array(z.string()).optional(),
  // Must be declared here as well as on GenerateImageIvokeParamsSchema: invoke() parses the
  // queue payload through this schema, and an undeclared key is stripped before it ever
  // reaches process() on the other side of SQS.
  referenceImageFabFileIds: z.array(z.string()).max(MAX_REFERENCE_IMAGES).optional(),
  /** Resolved by the API route. Defaults to 'fresh' if absent. */
  intent: PromptIntentSchema.optional(),
  /**
   * Minted per invoke() and carried on the queue message, so a redelivery cannot add duplicate file rows while a
   * retry of the quest (same questId) saves new ones. It dedupes rows, not content: a redelivery that re-renders
   * keeps the first run's files while quest.images shows the new render. Absent on messages queued before it existed.
   */
  generationId: z.string().optional(),
  adminRoleWithheld: z.boolean().optional(),
  /** The UserApiKey that authenticated the request; recorded on the settled ledger row. */
  apiKeyId: z.string().optional(),
  /**
   * Whether that key bills its owner or an organization. No longer read by the spend freeze check, which keeps
   * the acting user for every key.
   */
  apiKeyBillingOwnerType: z.enum([CreditHolderType.User, CreditHolderType.Organization]).optional(),
  /** The completion run this render bills against, its owner checked by the route; the hold claims its budget. */
  run: CompletionRunAttributionSchema.optional(),
});
export type ImageGenerationBody = z.infer<typeof ImageGenerationBodySchema>;

const IMAGE_GENERATION_FEATURE_LABEL = 'image generation';

/** Re-exported so the app wires the port without a new package subpath; ImageEdit takes the same port. */
export type { ImageCreditHolds } from './imageCreditHolds';

/** A paid call's completion run, its owner already checked by the route (resolvePaidCallRun). */
export type ImageGenerationRun = {
  attribution: CompletionRunAttribution;
  /**
   * Non-claiming pre-check: throws the run's 422 `run_budget_exhausted` when `requiredCredits` cannot
   * fit what the run has left. The claim itself is taken with the worker's credit hold.
   */
  assertHeadroom(requiredCredits: number): Promise<void>;
};

interface IImageGenerationServiceOptions {
  db: {
    sessions: {
      findById: (id: string) => Promise<ISessionDocument | null | undefined>;
      /** Feeds the sidebar's image marker (ISession.imageCount). Optional so test fakes compile. */
      incrementImageCount?: (sessionId: string, count: number) => Promise<void>;
    };
    quests: IChatHistoryItemRepository;
    connections: {
      findByUserId(userId: string): Promise<IConnection[]>;
      deleteByConnectionId(connectionId: string): Promise<void>;
    };
    adminSettings: IAdminSettingsRepository;
    users: IUserRepository;
    fabFiles: IFabFileRepository;
    creditTransactions?: ICreditTransactionRepository;
    usageEvents?: IUsageEventRepository;
    organizations: IOrganizationRepository;
    imageModerationIncidents?: { record(input: ImageModerationIncidentInput): Promise<unknown> };
    /** Checked before the provider call when credits are off; the credit hold checks it otherwise. */
    spendFreezes: Pick<ISpendFreezeRepository, 'findActiveForSubject'>;
    /** Per-key monthly spend cap, checked before the hold with credits on or off. */
    keySpend: KeySpendMeterDb;
  } & GetEffectiveApiKeyAdapters['db'];
  startImageGenerationProcess: (body: ImageGenerationBody) => Promise<void>;
  /** Reserves the estimate before the provider call. Required so the app factory cannot drop the hold. */
  creditHolds: ImageCreditHolds;
  /** organizationId is the org this request bills, so its model policy applies. */
  assertModelAdmission: (
    user: string | IUserDocument,
    modelId: string,
    adminRoleWithheld?: boolean,
    organizationId?: string | null,
    orgModelBackend?: ModelBackend | null,
    viaApiKey?: boolean
  ) => Promise<void>;
  /** Refuses a new request with a 429 once the free-tier daily image limit is spent; a queued one is never refused. */
  assertDailyLimit?: (userId: string, organizationId?: string | null) => Promise<void>;
  wsHttpsUrl: string;
  abilityGetter: (user: IUserDocument | undefined) => MongoAbility;
  logEvent: (
    event: LLMEventPayload,
    options?: { session?: mongoose.ClientSession; ability?: MongoAbility }
  ) => Promise<void>;
  /** Storage where the generated images will be stored. */
  storage: BaseStorage;
  fabFileStorage: BaseStorage;
  /** Keeps each generated image in the user's files. Required so the app factory cannot silently drop it. */
  saveGeneratedAsset: SaveGeneratedAssetFn;
  invokeSessionAutoNaming?: (sessionId: string, userId: string) => Promise<void>;
  /**
   * Publish a `session.summarize` event so the summarization Lambda runs after image generation.
   * Wiring this lets image-only sessions accumulate long-term context just like chat sessions -
   * the resolver in `resolveImagePrompt` then has more than the last 6 turns to ground on.
   */
  invokeSummarizeSession?: (
    sessionId: string,
    trigger: PersistedSessionSummaryTrigger,
    /** The image requester, who pays for the summary even on a session they only share. */
    payerId: string
  ) => Promise<void>;
  /** Lambda function name for image processing (from SST Resource.ImageProcessor.name) */
  imageProcessorLambdaName?: string;
  /** Checks a generated image for explicit content before it's stored. Optional so existing callers/tests keep compiling; the moderation hook is a no-op when absent. */
  imageModerationService?: ImageModerationService;
  /**
   * Resolves the acting user's owner-wide data-lake access. Threaded to `findAccessibleInIds` so a
   * lake-only image the workbench admitted still resolves as an image-gen input - parity with the
   * lake arm that predicate now carries. Optional so existing callers/tests keep compiling; absent
   * degrades to owner/share/global-read only (today's behaviour).
   */
  resolveLakeAccess?: (user: IUserDocument, logger: Logger) => Promise<AttachmentLakeAccess>;
}

async function imageUrlToBase64(imageUrl: string, trustConfiguredStorageOrigin = false): Promise<string> {
  // `downloadImageAsBuffer` handles both the data URLs GPT-Image-1 returns and the http(s) URLs
  // from DALL-E and friends, and SSRF-guards the latter. `trustConfiguredStorageOrigin` must only
  // be set true for a URL a caller just got back from `getSignedUrl` in this same request.
  const buffer = await downloadImageAsBuffer(imageUrl, { trustConfiguredStorageOrigin });
  return buffer.toString('base64');
}

// The input image fed to an image model. Two source shapes: a full workbench
// IFabFileDocument (rich metadata) or a synthesized stub from session history (just
// filePath + mimeType). Downstream dispatch only reads filePath and mimeType; everything
// else is optional and used only for logging. `filePath` matches IFabFileDocument's shape.
type SelectedImage = { filePath?: string; mimeType: string; id?: string; fileName?: string };

/** FabFile inputs of a generation. A message-history input is a generated-bucket key with no FabFile id, so no lineage. */
function lineageOf(
  imageSource: 'workbench' | 'message_history' | 'notebook_attachment',
  fileImage: SelectedImage | undefined,
  referenceImages: SelectedImage[]
): GeneratedAssetLineageEntry[] {
  const entries: GeneratedAssetLineageEntry[] = [];
  if (fileImage?.id && imageSource !== 'message_history') {
    entries.push({ fileId: fileImage.id, role: 'edit_source' });
  }
  for (const reference of referenceImages) {
    if (reference.id) entries.push({ fileId: reference.id, role: 'reference' });
  }
  return entries;
}

export class ImageGenerationService {
  private db: IImageGenerationServiceOptions['db'];
  private startImageGenerationProcess: IImageGenerationServiceOptions['startImageGenerationProcess'];
  private creditHolds: ImageCreditHolds;
  private assertModelAdmission: IImageGenerationServiceOptions['assertModelAdmission'];
  private assertDailyLimit: IImageGenerationServiceOptions['assertDailyLimit'];
  private wsHttpsUrl: string;
  private logEvent: IImageGenerationServiceOptions['logEvent'];
  private abilityGetter: IImageGenerationServiceOptions['abilityGetter'];
  private storage: BaseStorage;
  private fabFileStorage: BaseStorage;
  private saveGeneratedAsset: SaveGeneratedAssetFn;
  private tokenizer: TiktokenTokenizer;
  private invokeSessionAutoNaming: IImageGenerationServiceOptions['invokeSessionAutoNaming'];
  private invokeSummarizeSession: IImageGenerationServiceOptions['invokeSummarizeSession'];
  private imageProcessorLambdaName?: string;
  private imageModerationService?: ImageModerationService;
  private resolveLakeAccess?: IImageGenerationServiceOptions['resolveLakeAccess'];

  constructor(options: IImageGenerationServiceOptions) {
    this.db = options.db;
    this.startImageGenerationProcess = options.startImageGenerationProcess;
    this.creditHolds = options.creditHolds;
    this.assertModelAdmission = options.assertModelAdmission;
    this.assertDailyLimit = options.assertDailyLimit;
    this.wsHttpsUrl = options.wsHttpsUrl;
    this.logEvent = options.logEvent;
    this.storage = options.storage;
    this.fabFileStorage = options.fabFileStorage;
    this.saveGeneratedAsset = options.saveGeneratedAsset;
    this.abilityGetter = options.abilityGetter;
    // The service is cached per container, so the tokenizer must not keep a request's logger;
    // request-scoped calls go through withLogger(logger) instead.
    this.tokenizer = new TiktokenTokenizer({ logger: new Logger({ metadata: { component: 'tokenizer' } }) });
    this.invokeSessionAutoNaming = options.invokeSessionAutoNaming;
    this.invokeSummarizeSession = options.invokeSummarizeSession;
    this.imageProcessorLambdaName = options.imageProcessorLambdaName;
    this.imageModerationService = options.imageModerationService;
    this.resolveLakeAccess = options.resolveLakeAccess;
  }

  /**
   * Fire-and-forget summarization check after a successful image generation. The actual
   * summarization Lambda is async (EventBridge) so this only costs a session read plus
   * one indexed quest count (or zero when throttled). Errors are logged and never propagate -
   * summarization is best-effort and must not affect the image-gen response.
   */
  private async maybeSummarizeAfterImage(sessionId: string, payerId: string, logger: Logger): Promise<void> {
    if (!this.invokeSummarizeSession) return;
    const session = await this.db.sessions.findById(sessionId);
    if (!session) {
      logger.debug(`Skipping image-gen summarize check: session ${sessionId} not found`);
      return;
    }
    // Indexed rather than destructured - see the matching call in ChatCompletionFeatures.
    const decision = await shouldSummarizeSession(session, { db: this.db, logger });
    if (decision[0]) {
      logger.info(`Triggering notebook summarization from image-gen for session ${sessionId}`);
      await this.invokeSummarizeSession(sessionId, decision[1], payerId);
    }
  }

  public async invoke({
    body,
    userId,
    adminRoleWithheld,
    apiKeyId,
    apiKeyBillingOwnerType,
    run,
  }: {
    adminRoleWithheld?: boolean;
    apiKeyId?: string;
    apiKeyBillingOwnerType?: ApiKeyBillingOwnerType;
    body: z.infer<typeof GenerateImageIvokeParamsSchema>;
    userId: string;
    run?: ImageGenerationRun;
  }) {
    const now = new Date();

    const parsedBody = GenerateImageIvokeParamsSchema.parse(body);
    const { sessionId, prompt, model, questId, fabFileIds, promptEnhancement, organizationId, intent, ...rest } =
      parsedBody;
    // Fail rather than quietly render opaque or on a different model than the caller picked.
    if (rest.background === 'transparent' && !supportsTransparentBackgroundByCatalog(model)) {
      throw new BadRequestError(transparentBackgroundUnsupportedMessage(model));
    }
    await this.assertModelAdmission(userId, model, adminRoleWithheld, organizationId, undefined, Boolean(apiKeyId));
    await this.assertDailyLimit?.(userId, organizationId);
    const session = await this.db.sessions.findById(sessionId);
    if (!session) throw new NotFoundError('Session not found');
    // Before the quest exists, so the common refusal is the route's own 422 rather than a failed quest.
    if (run) await this.assertRunHeadroom(run, { ...rest, model });

    // Filter out undefined values from parameters
    const imageParameters = Object.fromEntries(
      Object.entries({
        // Extract OpenAI image generation parameters from the rest object
        n: rest.n,
        quality: rest.quality,
        style: rest.style,
        size: rest.size,
        width: rest.width,
        height: rest.height,
        aspect_ratio: rest.aspect_ratio,
        response_format: rest.response_format,
        // BFL-specific parameters
        safety_tolerance: rest.safety_tolerance,
        prompt_upsampling: rest.prompt_upsampling,
        seed: rest.seed,
        output_format: bflPicksOutputFormat(model) ? undefined : rest.output_format,
        background: rest.background,
        // `null` means "unset" for seed/output_format (both nullable), and PromptMetaZodSchema
        // declares these as plain optional numbers/enums, not nullable - a persisted `null` (the
        // client's own default) fails /api/feedback's validation when a bug report posts it back.
      }).filter(([_, value]) => value !== undefined && value !== null)
    );

    // Get session message history to build proper context
    const recentMessages = await this.db.quests.getMostRecentChatHistory(sessionId, 50);
    const totalMessageCount = recentMessages.length + 1; // +1 for this image generation request

    // The user's literal text - used for the chat bubble, transcript, and userPrompt telemetry.
    // The body's `prompt` (potentially rewritten by the resolver) is what flows to the image model.
    const displayPrompt = promptEnhancement?.originalPrompt ?? prompt;

    const promptMeta: Partial<PromptMeta> = {
      model: {
        name: model,
        parameters: imageParameters,
        type: 'image',
      },
      session: {
        id: sessionId,
        userId,
      },
      prompt: prompt,
      questId: questId,
      // Build comprehensive context similar to ChatCompletion
      context: {
        totalMessageCount: totalMessageCount,
        mementoCount: 0, // Image generation doesn't use mementos
        systemPrompt: 'Image generation request',
        userPrompt: displayPrompt,
        // Initialize file tracking (will be populated if fabFileIds are provided)
        attachedFiles: fabFileIds?.map(id => ({ id })) || [],
        // System prompt tracking (images don't typically use system prompts)
        sessionFileIds: [],
        messageFileIds: [],
        globalSystemFileIds: [],
        userSystemFileIds: [],
        projectSystemFileIds: [],
        dedupedSystemPrompts: [],
        totalSystemPromptCount: 0,
        duplicateSystemPromptCount: 0,
      },
      performance: {
        // Will be populated during processing
      },
      statusLog: [
        {
          status: 'Image generation started',
          timestamp: now,
        },
      ],
    };

    let quest;
    if (questId) {
      quest = await this.db.quests.findById(questId);
      if (!quest) throw new NotFoundError('Quest not found');
      // See ImageEdit's retry guard: bind the retried quest to the access-checked session.
      if (quest.sessionId !== sessionId) {
        Logger.globalInstance.warn(`Quest ${questId} does not belong to session ${sessionId}; refusing retry.`);
        throw new NotFoundError('Quest not found');
      }
      // If the quest is a retry, we need to clear out the replies and images
      quest.images = [];
      quest.replies = [];
      quest.status = undefined;
      // A failed run leaves `type: 'error'`, and the success path never resets it, so a successful
      // retry would still tell pollers and the callback to discard the render.
      quest.type = 'message';
      quest.errorCode = undefined;
      quest.promptMeta = promptMeta;

      if (promptEnhancement) {
        quest.promptEnhancement = promptEnhancement;
      }

      // `undefined` alone is dropped from $set, so the prior terminal status would survive and let
      // armGenerationCallback dispatch the previous run's outcome at once, and a stale errorCode
      // would outlive a successful retry. Unset both explicitly (mirrors ChatCompletionInvoke).
      await this.db.quests.update(
        {
          id: quest.id,
          images: quest.images,
          replies: quest.replies,
          type: quest.type,
          promptMeta: quest.promptMeta,
          promptEnhancement: quest.promptEnhancement,
        },
        { unset: ['status', 'errorCode'] }
      );
    } else {
      // Persist the user's literal prompt on the quest so the chat bubble shows what they actually
      // typed. The body's `prompt` carries the resolver's rewritten version (used by `process()` for
      // the image-model call) - these intentionally diverge for continuations so the rewrite stays
      // an implementation detail rather than appearing in the user's voice.
      quest = await this.db.quests.create({
        sessionId,
        prompt: displayPrompt,
        type: 'message',
        timestamp: now,
        replies: [],
        promptMeta,
        promptEnhancement,
      });
    }

    try {
      Logger.globalInstance.log(`[DEBUG INVOKE] Starting image generation process for quest ${quest.id}...`);

      await this.startImageGenerationProcess(
        ImageGenerationBodySchema.parse({
          userId: userId,
          questId: quest.id,
          prompt,
          model,
          ...rest,
          sessionId: session.id,
          fabFileIds,
          promptEnhancement,
          organizationId,
          intent,
          generationId: crypto.randomUUID(),
          adminRoleWithheld,
          apiKeyId,
          apiKeyBillingOwnerType,
          run: run?.attribution,
        })
      );

      Logger.globalInstance.log(`[DEBUG INVOKE] Image generation process initiated for quest ${quest.id}`);

      // In development mode, processing happens synchronously, so we should return the updated quest
      const isDevelopment = process.env.NODE_ENV === 'development' || process.env.BYPASS_QUEUE === 'true';
      if (isDevelopment) {
        Logger.globalInstance.log(`[DEBUG INVOKE] Development mode: Refetching updated quest...`);
        const updatedQuest = await this.db.quests.findById(quest.id);
        if (updatedQuest) {
          Logger.globalInstance.log(`[DEBUG INVOKE] ✅ Returning updated quest:`, {
            id: updatedQuest.id,
            status: updatedQuest.status,
            hasImages: !!updatedQuest.images?.length,
            imageCount: updatedQuest.images?.length,
          });
          return updatedQuest;
        } else {
          Logger.globalInstance.log(`[DEBUG INVOKE] ⚠️ Could not refetch quest, returning original`);
        }
      }
    } catch (error) {
      logImageGenerationFailure(Logger.globalInstance, '[DEBUG INVOKE] Error in image generation process:', error);

      let errorMessage = `Something went wrong. Please try again.`;
      if (isZodError(error)) {
        errorMessage = formatZodError(error);
      } else if (error instanceof Error) {
        errorMessage = error.message;
      }

      quest.type = 'error';
      quest.status = 'done';
      quest.reply = errorMessage;
      // Write only the fields this error path sets, not the whole stale quest: this catch can run
      // after the success-path update above, and a whole-doc write would clobber that update.
      // `status` settles the quest like process()'s own catch does, so a poller (and an armed
      // completion callback) sees a terminal failure instead of a quest stuck in flight.
      await this.db.quests.update({ id: quest.id, type: quest.type, status: quest.status, reply: quest.reply });
    }

    Logger.globalInstance.log(`[DEBUG INVOKE] Returning quest:`, {
      id: quest.id,
      status: quest.status,
      hasImages: !!quest.images?.length,
      imageCount: quest.images?.length,
    });
    return quest;
  }

  /**
   * Checks a run has room for the cheapest form of this render: no input images, which the worker
   * resolves and bills later, so it never refuses a render the worker's claim would admit.
   */
  private async assertRunHeadroom(
    run: ImageGenerationRun,
    {
      model,
      n,
      size,
      quality,
    }: Pick<z.infer<typeof GenerateImageIvokeParamsSchema>, 'model' | 'n' | 'size' | 'quality'>
  ) {
    const settings = await getSettingsMap(this.db, { skipCache: true });
    if (!getSettingsValue('enforceCredits', settings)) return;
    const { requiredCredits } = this.estimateCredits(
      { id: model },
      isKontextModel(model) ? 1 : (n ?? 1),
      {
        // The invoke params carry a free-form model id; estimateCredits rejects an unpriced one.
        model: model as CostInput['model'],
        size: isGPTImageModel(model) && size ? resolveGptImageGenerateSize(model, size) : size,
        quality: resolveBilledImageQuality(model, quality),
        inputImageCount: 0,
      },
      Logger.globalInstance
    );
    await run.assertHeadroom(requiredCredits);
  }

  /** Prices a request; the balance and member-cap checks happen atomically in creditHolds.hold. */
  private estimateCredits(modelInfo: { id: string }, n: number = 1, input: CostInput, logger: Logger) {
    let usdCost = 0;
    // Input images are billed once per request, outside the `* n` (see getInputImageCost).
    let inputUsd = 0;

    if (isGPTImageModel(modelInfo.id)) {
      const openAiCostCalculator = new OpenAIImageCostCalculator();
      usdCost = openAiCostCalculator.getCost(input as OpenAICostInput);
      inputUsd = openAiCostCalculator.getInputImageCost(input as OpenAICostInput);
    } else if (isBflImageModel(modelInfo.id) && modelInfo.id !== ImageModels.FLUX_PRO_FILL) {
      // Fill bills through the edit path, which dispatches from there; every other BFL
      // generation model is priced here by the family predicate, so a newly curated id
      // cannot fall through to "Model not supported".
      const fluxCostCalculator = new FluxImageCostCalculator();
      usdCost = fluxCostCalculator.getCost({
        model: modelInfo.id,
      });
    } else if (modelInfo.id === ImageModels.GROK_IMAGINE_IMAGE_QUALITY) {
      usdCost = 0.055;
    } else if (isGeminiImageModel(modelInfo.id)) {
      // Gemini image generation cost
      const geminiCostCalculator = new GeminiImageCostCalculator();
      usdCost = geminiCostCalculator.getCost({
        model: modelInfo.id,
      });
    } else {
      logger.error(`No cost calculator found for model: ${modelInfo.id}`);
      throw new BadRequestError(`Model not supported: "${modelInfo.id}"`);
    }

    const requiredCredits = usdToCredits(usdCost * n + inputUsd);

    if (!Number.isFinite(requiredCredits)) {
      throw new InternalServerError(`Unable to compute credit cost for model "${modelInfo.id}" (got ${usdCost}).`);
    }

    // requiredCredits is the rounded-up hold; the final debit settles usdCost stochastically.
    return { requiredCredits, usdCost: usdCost * n + inputUsd };
  }

  private addStatusToQuest(quest: IChatHistoryItemDocument, status: string, userId: string) {
    quest.promptMeta = materializePromptMetaSession(quest.promptMeta, { sessionId: quest.sessionId, userId });
    if (!quest.promptMeta.statusLog) {
      quest.promptMeta.statusLog = [];
    }
    quest.promptMeta.statusLog.push({
      status,
      timestamp: new Date(),
    });
  }

  /**
   * Resolve the single input image (if any) fed to an image model. Precedence:
   *   1. Workbench upload on this request (explicit user intent).
   *   2. Otherwise, when the model accepts image input (required, or optional on a
   *      continuation), the newest usable image already in the notebook - either a prior
   *      *generated* image (msg.images) or an image the user *attached* to an earlier
   *      message (msg.fabFileIds, the "notebook context" case).
   * A model that accepts no image input at all ('none') always resolves to no image, so a
   * stray attachment is never forwarded to a provider that would reject it.
   *
   * imageSource tells the caller which bucket to sign filePath against: 'workbench' and
   * 'notebook_attachment' are fabFiles (fabFileStorage); 'message_history' is a generated
   * image (this.storage).
   */
  private async selectInputImage({
    sessionId,
    fabFileIds,
    referenceImageFabFileIds,
    userId,
    userGroups,
    lakeAccess,
    model,
    modelInfo,
    intent,
    logger,
  }: {
    sessionId: string;
    fabFileIds?: string[];
    referenceImageFabFileIds?: string[];
    userId: string;
    userGroups?: string[];
    lakeAccess?: AttachmentLakeAccess;
    model: string;
    modelInfo: ModelInfo;
    intent: z.infer<typeof PromptIntentSchema>;
    logger: Logger;
  }): Promise<{
    fileImage?: SelectedImage;
    imageSource: 'workbench' | 'message_history' | 'notebook_attachment';
    referenceImages: SelectedImage[];
  }> {
    // Access-scoped: a caller-supplied fabFileId the caller cannot access is dropped here,
    // never presigned or fed to a provider (owner/share/group/global-read only).
    const fabFiles = await this.db.fabFiles.findAccessibleInIds(fabFileIds || [], { userId, userGroups }, lakeAccess);
    const workbenchFiles = takesBflInputImageList(model)
      ? (fabFileIds ?? [])
          .map(id => fabFiles.find(file => file.id === id))
          .filter((file): file is IFabFileDocument => !!file)
      : fabFiles;
    const workbenchImage = workbenchFiles.find(file => file.mimeType.startsWith('image'));

    const referenceImages = await this.resolveReferenceImages({
      referenceImageFabFileIds: takesBflInputImageList(model)
        ? [
            ...workbenchFiles
              .filter(file => file.mimeType.startsWith('image') && file.id !== workbenchImage?.id)
              .map(file => file.id)
              .filter((id): id is string => !!id),
            ...(referenceImageFabFileIds ?? []),
          ].filter(id => id !== workbenchImage?.id)
        : referenceImageFabFileIds,
      userId,
      userGroups,
      lakeAccess,
      model,
      logger,
    });

    // An explicit workbench upload must not be fed into generation while it's held (pending
    // scan) or blocked - checked once here before any per-model getSignedUrl branch.
    if (workbenchImage && !isImageServeable(workbenchImage)) {
      throw new BadRequestError('The uploaded image is not available (moderation pending or blocked)');
    }

    let fileImage: SelectedImage | undefined = workbenchImage;
    let imageSource: 'workbench' | 'message_history' | 'notebook_attachment' = 'workbench';

    if (!fileImage) {
      const shouldCarryForwardSessionImage =
        requiresImageInput(model) || (modelInfo.supportsImageVariation && intent === 'continuation');

      logger.debug('Image selection (no workbench file)', {
        model,
        intent,
        supportsImageVariation: modelInfo.supportsImageVariation,
        requiresImageInput: requiresImageInput(model),
        shouldCarryForwardSessionImage,
      });

      if (shouldCarryForwardSessionImage) {
        // Newest-first. Take the first usable image from EITHER a prior *generated* image
        // (msg.images) OR an image the user *attached* to an earlier message (msg.fabFileIds
        // - the "notebook context" case). Without the fabFileIds branch an image dropped into
        // the conversation earlier is invisible here, so required-input models (Kontext/Fill)
        // wrongly report "no input image" even though one is present in the notebook.
        const recentMessages = await this.db.quests.getMostRecentChatHistory(sessionId, 50);

        // Batch every attached fabFile across the scanned turns into ONE lookup rather than a
        // findAllInIds per message - a heavy-attachment notebook (PDFs/code on earlier turns)
        // must not fan out dozens of sequential roundtrips on the image-gen critical path.
        const attachedIds = [...new Set(recentMessages.flatMap(msg => msg.fabFileIds ?? []))];
        const attachedById = new Map<string, IFabFileDocument>();
        if (attachedIds.length) {
          for (const file of await this.db.fabFiles.findAccessibleInIds(
            attachedIds,
            { userId, userGroups },
            lakeAccess
          )) {
            if (file.id) attachedById.set(file.id, file);
          }
        }

        for (const msg of recentMessages) {
          if (msg.type === 'error') continue;

          if (msg.images?.length) {
            fileImage = { filePath: msg.images[0], mimeType: 'image/png' };
            imageSource = 'message_history';
            logger.debug('Carrying forward prior generated image', {
              messageId: msg.id,
              timestamp: msg.timestamp,
            });
            break;
          }

          const attachedImage = (msg.fabFileIds ?? [])
            .map(id => attachedById.get(id))
            .find(
              (file): file is IFabFileDocument => !!file && file.mimeType.startsWith('image') && isImageServeable(file)
            );
          if (attachedImage) {
            fileImage = attachedImage;
            imageSource = 'notebook_attachment';
            logger.debug('Carrying forward prior attached image (notebook context)', {
              messageId: msg.id,
              timestamp: msg.timestamp,
              fabFileId: attachedImage.id,
            });
            break;
          }
        }

        if (!fileImage) {
          logger.debug('No prior session image available to carry forward');
        }
      }
    }

    // A model that accepts no image input at all ('none': not required and no variation
    // support) must never forward an attached/context image to the provider - some providers
    // (e.g. OpenAI's non-variation models) reject the request outright and it surfaces as an
    // error quest. Drop the image and fall back to text-to-image.
    const acceptsImageInput = requiresImageInput(model) || modelInfo.supportsImageVariation;
    if (fileImage && !acceptsImageInput) {
      logger.debug('Dropping image input for model that does not accept images', { model, imageSource });
      fileImage = undefined;
    }

    const selectedReferenceImages =
      takesBflInputImageList(model) && fileImage?.id
        ? referenceImages.filter(reference => reference.id !== fileImage.id)
        : referenceImages;
    if (
      takesBflInputImageList(model) &&
      selectedReferenceImages.length + (fileImage?.filePath ? 1 : 0) > getMaxReferenceImages(model)
    ) {
      throw new BadRequestError(`At most ${getMaxReferenceImages(model)} input images may be supplied for ${model}`);
    }

    logger.debug('Image selection result', {
      hasImage: !!fileImage,
      imageSource,
      imageId: fileImage?.id,
      fileName: fileImage?.fileName,
      referenceImageCount: selectedReferenceImages.length,
    });

    return { fileImage, imageSource, referenceImages: selectedReferenceImages };
  }

  /**
   * Resolves explicit gpt-image style anchors, in the caller's order.
   *
   * Strict where selectInputImage's other branches are lenient: a reference the caller named
   * but we cannot serve is a BadRequestError, not a silent drop. The lenient branches guess
   * (carry-forward, a stray workbench attachment) so dropping one loses nothing, but these ids
   * were asked for by name - rendering three of four anchors would bill the user for an image
   * they did not describe, with nothing in the response to say why it looks wrong.
   *
   * Anchors are never carried forward from session history; only this explicit field produces
   * them, except FLUX.2 and FLUX 3 also accept the current workbench images as inputs.
   */
  private async resolveReferenceImages({
    referenceImageFabFileIds,
    userId,
    userGroups,
    lakeAccess,
    model,
    logger,
  }: {
    referenceImageFabFileIds?: string[];
    userId: string;
    userGroups?: string[];
    lakeAccess?: AttachmentLakeAccess;
    model: string;
    logger: Logger;
  }): Promise<SelectedImage[]> {
    if (!referenceImageFabFileIds?.length) {
      return [];
    }

    const maxReferenceImages = getMaxReferenceImages(model);
    if (!maxReferenceImages) {
      logger.debug('Dropping reference images for a model that cannot carry them', {
        model,
        requested: referenceImageFabFileIds.length,
      });
      return [];
    }

    // A repeated id would occupy an anchor slot and pay OpenAI's per-image input cost twice
    // for bytes the model has already seen. First occurrence wins, so the caller's ordering
    // survives de-duplication.
    const uniqueIds = [...new Set(referenceImageFabFileIds)];

    // Belt-and-braces: the request schemas cap this, but process() is also reachable from the
    // queue, where a stale in-flight payload predates the cap. Counted after de-duplication,
    // because the cap exists to bound how many images we actually pay to send.
    if (uniqueIds.length > maxReferenceImages) {
      throw new BadRequestError(`At most ${maxReferenceImages} reference images may be supplied for ${model}`);
    }

    const files = await this.db.fabFiles.findAccessibleInIds(uniqueIds, { userId, userGroups }, lakeAccess);
    const byId = new Map(files.filter(file => !!file.id).map(file => [file.id as string, file]));

    // Mapped over the requested ids rather than over `files`, so the provider receives the
    // anchors in the order the caller listed them.
    return uniqueIds.map(id => {
      const file = byId.get(id);
      if (!file) throw new BadRequestError(`Reference image ${id} was not found or is not accessible`);
      if (!file.mimeType.startsWith('image')) throw new BadRequestError(`Reference image ${id} is not an image`);
      if (!isImageServeable(file)) {
        throw new BadRequestError(`Reference image ${id} is not available (moderation pending or blocked)`);
      }
      // Without a storage path there is nothing to presign. An error rather than a skip, so a
      // half-rendered set can never reach the provider through this path either.
      if (!file.filePath) throw new BadRequestError(`Reference image ${id} has no stored file`);
      return file;
    });
  }

  public async process({ body, logger }: { body: z.infer<typeof ImageGenerationBodySchema>; logger: Logger }) {
    const startTime = Date.now();
    const {
      sessionId,
      questId,
      userId,
      adminRoleWithheld,
      apiKeyId,
      apiKeyBillingOwnerType,
      prompt,
      model,
      n = 1,
      width,
      height,
      size,
      quality,
      style,
      safety_tolerance,
      prompt_upsampling,
      seed,
      output_format,
      background,
      aspect_ratio,
      fabFileIds,
      referenceImageFabFileIds,
      organizationId,
      intent = 'fresh',
      generationId,
      run,
    } = ImageGenerationBodySchema.parse(body);
    const billedN = isKontextModel(model) ? 1 : n;

    // BFL and Gemini reject webp; only the gpt-image branch below gets the raw value.
    const nonWebpOutputFormat = toNonWebpOutputFormat(output_format);

    logger.updateMetadata({ notebookId: sessionId, questId, userId });

    const quest = await this.db.quests.findById(questId);
    if (!quest) throw new NotFoundError('Quest not found');
    // A duplicate delivery of an already-settled job must not flip it back to running.
    if (isSettledQuestStatus(quest.status)) {
      logger.warn('Image generation skipped: quest already settled', { questId, status: quest.status });
      return;
    }
    quest.status = 'running';

    const parseQuestToStreamPayload = (quest: IChatHistoryItemDocument) => {
      return {
        id: questId,
        sessionId: sessionId,
        reply: quest.reply,
        replies: quest.replies,
        type: quest.type,
        status: quest.status,
        images: quest.images,
        errorCode: quest.errorCode,
      };
    };

    const clientMessageSender = new ClientMessageSender(this.db, logger);
    const wsEndpoint = this.wsHttpsUrl;

    // Persist status='running' + heartbeat updatedAt so a hung/killed render is recoverable by the
    // check-timeout endpoint. Disposer is cleared in the finally below. See startQuestHeartbeat.
    let stopHeartbeat: (() => void) | undefined;
    // Cleared once settled; the finally returns a hold still set (a failure or an early return).
    let creditHold: PersistedCreditHold | undefined;
    // A redelivery that found this generation's hold already taken: settling it is safe (settlement
    // claims the row once), but releasing it could refund a hold the first delivery is still rendering
    // under, so a failure leaves it to that delivery or the expired-hold sweep.
    let holdReused = false;

    try {
      stopHeartbeat = await startQuestHeartbeat(this.db, quest, logger, 'image-heartbeat');

      // Fetch user and organization in parallel
      const [user, organization] = await Promise.all([
        this.db.users.findById(userId),
        organizationId ? this.db.organizations.findById(organizationId) : Promise.resolve(null),
      ]);
      if (!user) throw new NotFoundError('User not found');
      await this.assertModelAdmission(user, model, adminRoleWithheld, organizationId, undefined, Boolean(apiKeyId));

      // Owner-wide lake access for scoping the input-image lookup: a lake-only image the workbench
      // admitted must still resolve here. Absent resolver (or a resolution outage) degrades to
      // owner/share/global-read only - never widens, never fails the run.
      const lakeAccess = this.resolveLakeAccess ? await this.resolveLakeAccess(user, logger) : undefined;

      // skipCache: enforceCredits gates money (and ModerationEnabled below gates content safety),
      // and this host may outlive the admin's write to either.
      const settings = await getSettingsMap(this.db, { skipCache: true });
      const adminSettingsEnforceCredits = getSettingsValue('enforceCredits', settings);

      const apiKeyTable = await getEffectiveLLMApiKeys(userId, { db: this.db, getSettingsByNames });
      const models = await getAvailableModels(apiKeyTable);
      if (!apiKeyTable.openai && !apiKeyTable.bfl && !apiKeyTable.xai && !apiKeyTable.gemini)
        throw new NotFoundError('API Key not found');
      const modelInfo = models.find(m => m.id === model);
      if (!modelInfo) throw new BadRequestError(`Invalid model: "${model}" is not available`);
      if (apiKeyTable[modelInfo.backend as keyof typeof apiKeyTable] === 'expired')
        throw new InternalServerError(`Model API key is expired for backend: "${modelInfo.backend}"`);

      // Resolve a GPT-Image size exactly as OpenAIImageService will before it renders, so the
      // credit hold below prices the image that is actually produced. BFL sizes like '1440x810'
      // reach here when the user switched models without resetting their size, or when the
      // transparent-background step-down above moved a gpt-image-2-only size onto gpt-image-1.5.
      // Other providers keep their size: the OpenAI rule would measure them as dall-e.
      const effectiveSize = isGPTImageModel(model) && size ? resolveGptImageGenerateSize(model, size) : size;
      if (effectiveSize !== size) {
        logger.debug('Normalizing image size not supported by the resolved model', {
          resolvedModel: model,
          requestedSize: size,
          normalizedSize: effectiveSize,
        });
      }

      let usageCostUsd = 0;

      // Encode the prompt to tokens
      const tokenizer = this.tokenizer.withLogger(logger);
      const promptTokens = await tokenizer.encodeTokens(prompt, model);

      this.addStatusToQuest(quest, 'Preparing to paint...', userId);
      await clientMessageSender.sendToClient(userId, wsEndpoint, {
        action: 'streamed_chat_completion',
        quest: parseQuestToStreamPayload(quest),
        statusMessage: 'Preparing to paint...',
      });

      if (getSettingsValue('ModerationEnabled', settings)) {
        this.addStatusToQuest(quest, 'Checking prompt...', userId);
        await clientMessageSender.sendToClient(userId, wsEndpoint, {
          action: 'streamed_chat_completion',
          quest: parseQuestToStreamPayload(quest),
          statusMessage: 'Checking prompt...',
        });
        // Only moderate if using OpenAI (BFL models have their own safety_tolerance)
        const isBFLModelForModeration = isBflImageModel(model);
        const moderationOpenaiKey = resolveModerationOpenaiKey(
          apiKeyTable.openai,
          getSettingsValue('openaiDemoKey', settings)
        );
        if (!isBFLModelForModeration && moderationOpenaiKey) {
          await new OpenaiModerationsService(moderationOpenaiKey, logger).checkPrompt(prompt);
        }
      }

      const {
        prompt: truncatedPrompt,
        tokenCount: sentPromptTokens,
        truncated,
      } = await truncateImagePrompt({
        prompt,
        promptTokens,
        maxTokens: models.find(m => m.id === model)?.max_tokens,
        tokenizer,
        modelId: model,
        logger,
      });

      if (truncated) {
        this.addStatusToQuest(quest, 'Trimming the prompt...', userId);
        await clientMessageSender.sendToClient(userId, wsEndpoint, {
          action: 'streamed_chat_completion',
          quest: parseQuestToStreamPayload(quest),
          statusMessage: 'Trimming the prompt...',
        });
      }

      this.addStatusToQuest(quest, 'Now painting...', userId);
      await clientMessageSender.sendToClient(userId, wsEndpoint, {
        action: 'streamed_chat_completion',
        quest: parseQuestToStreamPayload(quest),
        statusMessage: 'Now painting...',
      });

      const { fileImage, imageSource, referenceImages } = await this.selectInputImage({
        sessionId,
        fabFileIds,
        referenceImageFabFileIds,
        userId,
        userGroups: user.groups ?? undefined,
        lakeAccess,
        model,
        modelInfo,
        intent,
        logger,
      });

      // Validated after selectInputImage so the input images billed are the ones actually sent:
      // the primary (if any) plus every resolved reference. With no primary the first reference
      // is promoted into its slot, which referenceImages already counts.
      await assertKeyMonthlySpendWithinCap(apiKeyId, this.db.keySpend);
      if (adminSettingsEnforceCredits && model && !!this.db.creditTransactions) {
        const { requiredCredits, usdCost } = this.estimateCredits(
          modelInfo,
          billedN,
          {
            model,
            size: effectiveSize,
            quality: resolveBilledImageQuality(model, quality),
            inputImageCount: (fileImage?.filePath ? 1 : 0) + referenceImages.length,
          },
          logger
        );
        // An atomic decrement, not a balance read: concurrent runs cannot all pass on one balance.
        const held = await this.creditHolds.hold({
          userId,
          organizationId: organization ? organization.id : null,
          requiredCredits,
          featureLabel: IMAGE_GENERATION_FEATURE_LABEL,
          logger,
          apiKeyId,
          apiKeyBillingOwnerType,
          ...(run && { run }),
          ...(generationId && { holdKey: `image_generation:${generationId}` }),
        });
        creditHold = held;
        holdReused = held.reused === true;
        if (holdReused) logger.warn('Image generation reusing the credit hold of an earlier delivery', { questId });
        quest.creditsUsed = requiredCredits;
        usageCostUsd = usdCost;
      } else {
        await assertSpendNotFrozen(
          spendFreezeSubjectForHold({
            userId,
            organizationId: organization ? organization.id : null,
            apiKeyId,
          }),
          { db: { spendFreezes: this.db.spendFreezes } }
        );
      }

      // Choose the appropriate service based on the model
      const isBFLModel = isBflImageModel(model);
      const isXAIModel = (XAI_IMAGE_MODELS as readonly string[]).includes(model);
      const isGeminiModel = isGeminiImageModel(model);

      let imageProviderUsage: IImageProviderUsage | undefined;
      let service: OpenAIImageService | BFLImageService | XAIImageService | GeminiImageService;
      if (isBFLModel) {
        service = aiImageService('bfl', apiKeyTable.bfl!, logger, this.imageProcessorLambdaName);
      } else if (isXAIModel) {
        service = aiImageService('xai', apiKeyTable.xai!, logger, this.imageProcessorLambdaName);
      } else if (isGeminiModel) {
        service = aiImageService('gemini', apiKeyTable.gemini!, logger, this.imageProcessorLambdaName);
      } else {
        service = aiImageService('openai', apiKeyTable.openai!, logger, this.imageProcessorLambdaName, usage => {
          imageProviderUsage = usage;
        });
      }

      let images: string[] = [];
      if (isXAIModel) {
        Logger.globalInstance.debug(`[DEBUG] === XAI IMAGE PROCESSING ===`);

        // XAI specific options - simplified for basic text-to-image generation
        Logger.globalInstance.debug(`[DEBUG] XAI model parameters:`, {
          model,
          promptLength: truncatedPrompt.length,
          n,
        });

        images = await (service as XAIImageService).generate(truncatedPrompt, {
          model,
          n,
          user: userId,
        });
      } else if (isGeminiModel) {
        Logger.globalInstance.debug(`[DEBUG] === GEMINI IMAGE PROCESSING ===`);

        // Gemini specific options
        Logger.globalInstance.debug(`[DEBUG] Gemini model parameters:`, {
          model,
          promptLength: truncatedPrompt.length,
          n,
          aspect_ratio,
          output_format: nonWebpOutputFormat,
          safety_tolerance,
        });

        const geminiService = service as GeminiImageService;
        let base64Image: string | undefined;

        if (fileImage?.filePath) {
          try {
            let imageUrl: string | undefined;
            if ((imageSource === 'workbench' || imageSource === 'notebook_attachment') && fileImage.filePath) {
              Logger.globalInstance.debug(`[DEBUG] Gemini edit: generating signed URL for fabFile image`);
              imageUrl = await this.fabFileStorage.getSignedUrl(fileImage.filePath);
            } else if (imageSource === 'message_history' && fileImage.filePath) {
              // Message history images are stored as S3 keys (filenames), not full URLs
              // Need to get a signed URL to access them
              Logger.globalInstance.debug(`[DEBUG] Gemini edit: generating signed URL for message history image`);
              imageUrl = await this.storage.getSignedUrl(fileImage.filePath);
            } else {
              imageUrl = fileImage.filePath;
            }

            if (imageUrl) {
              Logger.globalInstance.debug(`[DEBUG] Gemini edit: converting input image to base64`, {
                urlPreview: imageUrl.substring(0, 100) + '...',
              });
              // `imageUrl` is always a fabFile/storage `getSignedUrl` result or an internal
              // storage key above, never a caller-supplied string.
              base64Image = await imageUrlToBase64(imageUrl, true);
              Logger.globalInstance.debug(`[DEBUG] Gemini edit: base64 conversion successful`, {
                length: base64Image.length,
              });
            }
          } catch (error) {
            Logger.globalInstance.error(
              `[DEBUG] Gemini edit: failed to prepare input image, falling back to text-to-image`,
              error
            );
            base64Image = undefined;
          }
        }

        if (base64Image) {
          const preparedImage = base64Image;
          Logger.globalInstance.debug(`[DEBUG] Gemini edit: using existing image input`, {
            model,
            n,
            aspect_ratio,
            output_format: nonWebpOutputFormat,
            safety_tolerance,
          });
          const editPromises = Array.from({ length: n }, () =>
            geminiService.edit(preparedImage, truncatedPrompt, {
              model,
              aspect_ratio,
              output_format: nonWebpOutputFormat,
              safety_tolerance,
            })
          );
          const editResponses: ImageEditResponse[] = await Promise.all(editPromises);

          // Check if any responses are clarifications
          const clarificationResponse = editResponses.find(
            (response): response is Extract<ImageEditResponse, { type: 'clarification' }> =>
              response.type === 'clarification'
          );

          if (clarificationResponse) {
            // Gemini is requesting clarification
            Logger.globalInstance.debug('[DEBUG] Gemini is requesting clarification:', {
              clarificationId: clarificationResponse.clarificationId,
              questionPreview: clarificationResponse.question.substring(0, 100) + '...',
            });

            // Store clarification in quest and send to client
            quest.reply = `**Clarification Needed:**\n\n${clarificationResponse.question}\n\n_Please provide more details about what you'd like me to do with the image._`;
            quest.type = 'message'; // Keep as message type so user can respond
            quest.status = 'done';

            // Store clarification metadata for potential future retry
            quest.promptMeta = materializePromptMetaSession(quest.promptMeta, { sessionId, userId });
            (quest.promptMeta as PromptMeta & { imageClarification?: Record<string, unknown> }).imageClarification = {
              clarificationId: clarificationResponse.clarificationId,
              question: clarificationResponse.question,
              originalPrompt: clarificationResponse.originalPrompt,
              timestamp: new Date(),
            };

            this.addStatusToQuest(quest, 'Clarification requested', userId);
            await this.db.quests.update({
              id: quest.id,
              reply: quest.reply,
              type: quest.type,
              status: quest.status,
              promptMeta: quest.promptMeta,
              creditsUsed: quest.creditsUsed,
            });
            await clientMessageSender.sendToClient(userId, wsEndpoint, {
              action: 'streamed_chat_completion',
              quest: parseQuestToStreamPayload(quest),
              statusMessage: null,
            });

            // Exit early - don't try to process images
            return;
          }

          // All responses are successful, extract data URLs
          images = editResponses.map((response: ImageEditResponse) => {
            if (response.type === 'success') {
              return response.dataUrl;
            }
            throw new InternalServerError('Unexpected response type from image service');
          });
        } else {
          Logger.globalInstance.debug(`[DEBUG] Gemini generation: proceeding without input image`);
          images = await geminiService.generate(truncatedPrompt, {
            model,
            n,
            aspect_ratio,
            output_format: nonWebpOutputFormat,
            safety_tolerance,
            // prompt_upsampling/seed are intentionally passed through here - Gemini's own adapter
            // (GeminiImageService.buildGenerationConfig()) is the single place that refuses to
            // forward them to Google's API, since it rejects their mere presence.
            prompt_upsampling,
            seed,
          });
        }
      } else if (isBFLModel) {
        Logger.globalInstance.debug(`[DEBUG] === BFL IMAGE PROCESSING ===`);
        // BFL specific options. Use isKontextModel (not requiresImageInput) so Fill,
        // which also requires an input image, is never misrouted through the Kontext
        // transform branch below - Fill inpainting is dispatched via ImageEdit instead.
        const isKontextModelBranch = isKontextModel(model);
        const isBFLUltraModel = model === ImageModels.FLUX_PRO_ULTRA;

        Logger.globalInstance.debug(`[DEBUG] BFL model analysis:`, {
          model,
          isKontextModel: isKontextModelBranch,
          isBFLUltraModel,
          width,
          height,
          aspect_ratio,
          output_format: nonWebpOutputFormat,
          safety_tolerance,
          prompt_upsampling,
          seed,
        });

        // Handle different image sources
        let imageUrl: string | undefined;
        Logger.globalInstance.debug(`[DEBUG] Processing image URL for source: ${imageSource}`);

        if (fileImage?.filePath) {
          Logger.globalInstance.debug(
            `[DEBUG] FileImage filePath exists:`,
            fileImage.filePath.substring(0, 100) + '...'
          );

          if (imageSource === 'workbench' || imageSource === 'notebook_attachment') {
            Logger.globalInstance.debug(`[DEBUG] Getting signed URL for fabFile image (${imageSource})...`);
            try {
              imageUrl = await this.fabFileStorage.getSignedUrl(fileImage.filePath);
              Logger.globalInstance.debug(`[DEBUG] ✅ Got signed URL:`, imageUrl.substring(0, 100) + '...');
            } catch (error) {
              Logger.globalInstance.error(`[DEBUG] ❌ Error getting signed URL:`, error);
              throw error;
            }
          } else {
            // Message history images are stored as S3 keys (filenames), not full URLs
            // Need to get a signed URL to access them from the generated images storage
            Logger.globalInstance.debug(`[DEBUG] Getting signed URL for message history image...`);
            try {
              imageUrl = await this.storage.getSignedUrl(fileImage.filePath);
              Logger.globalInstance.debug(
                `[DEBUG] ✅ Got signed URL for message history:`,
                imageUrl.substring(0, 100) + '...'
              );
            } catch (error) {
              Logger.globalInstance.error(`[DEBUG] ❌ Error getting signed URL for message history:`, error);
              throw error;
            }
          }
        } else {
          Logger.globalInstance.debug(`[DEBUG] ⚠️ No fileImage.filePath available`);
        }

        Logger.globalInstance.debug(`[DEBUG] Converting image URL to base64...`, {
          hasImageUrl: !!imageUrl,
          urlLength: imageUrl?.length,
        });

        let base64Image: string | undefined;
        if (imageUrl) {
          try {
            // `imageUrl` above always came from `fabFileStorage.getSignedUrl` or `storage.getSignedUrl`.
            base64Image = await imageUrlToBase64(imageUrl, true);
            Logger.globalInstance.debug(`[DEBUG] ✅ Base64 conversion successful:`, {
              base64Length: base64Image.length,
              preview: base64Image.substring(0, 50) + '...',
            });
          } catch (error) {
            Logger.globalInstance.error(`[DEBUG] ❌ Error converting to base64:`, error);
            throw error;
          }
        } else {
          Logger.globalInstance.debug(`[DEBUG] ⚠️ No imageUrl available for base64 conversion`);
        }

        const referenceImageData = takesBflInputImageList(model)
          ? await Promise.all(
              referenceImages.map(async reference => {
                const url = await this.fabFileStorage.getSignedUrl(reference.filePath as string);
                return imageUrlToBase64(url, true);
              })
            )
          : [];

        if (isKontextModelBranch) {
          Logger.globalInstance.debug(`[DEBUG] === KONTEXT MODEL PROCESSING ===`);
          Logger.globalInstance.debug(`[DEBUG] Kontext model validation:`, {
            hasBase64Image: !!base64Image,
            base64ImageLength: base64Image?.length,
            model,
            truncatedPromptLength: truncatedPrompt.length,
          });

          // Kontext models require an input image for transformation
          if (!base64Image) {
            const errorMsg =
              '❌ Kontext models require an input image for transformation. Please either:\n1. Upload an image to the workbench, or\n2. Generate an image in this conversation first.\n\nTip: Try generating an image with a text-to-image model first (like Flux Pro or GPT-Image), then apply Kontext transformations.';
            throw new ImageInputRejectedError(errorMsg, { model, reason: 'missing_input_image' });
          }

          Logger.globalInstance.debug(`[DEBUG] ✅ Kontext validation passed, calling transform...`);

          const transformParams = {
            model: model as ImageModels.FLUX_KONTEXT_PRO | ImageModels.FLUX_KONTEXT_MAX,
            safety_tolerance,
            prompt_upsampling,
            seed,
            output_format: nonWebpOutputFormat ?? undefined,
            aspect_ratio,
          };

          Logger.globalInstance.debug(`[DEBUG] Transform parameters:`, transformParams);
          Logger.globalInstance.debug(`[DEBUG] Prompt preview:`, truncatedPrompt.substring(0, 100) + '...');

          const transformedImage = await (service as BFLImageService).transform(
            base64Image,
            truncatedPrompt,
            transformParams
          );
          Logger.globalInstance.debug(`[DEBUG] Transform successful:`, {
            resultType: typeof transformedImage,
            resultLength: transformedImage?.length,
            resultPreview: transformedImage?.substring(0, 100) + '...',
          });
          images = [transformedImage];
        } else if (isBFLUltraModel) {
          // For Ultra models, use aspect_ratio
          images = await service.generate(truncatedPrompt, {
            width: undefined,
            height: undefined,
            aspect_ratio: aspect_ratio || '16:9',
            user: userId,
            model: ImageModels.FLUX_PRO_ULTRA,
            safety_tolerance,
            prompt_upsampling,
            image_prompt: base64Image,
            seed,
            output_format: nonWebpOutputFormat,
            n,
          });
        } else {
          // For regular Pro models, use width and height
          images = await service.generate(truncatedPrompt, {
            ...resolveImageDimensions({ width, height, size: effectiveSize }, BFL_DIMENSION_BOUNDS),
            user: userId,
            model: model as BFLImageModel,
            safety_tolerance,
            ...(takesBflInputImageList(model)
              ? { reference_images: [...(base64Image ? [base64Image] : []), ...referenceImageData] }
              : { image_prompt: base64Image }),
            prompt_upsampling,
            seed,
            output_format: nonWebpOutputFormat,
            n,
          });
        }
      } else {
        Logger.globalInstance.debug(`[DEBUG] === OPENAI IMAGE PROCESSING ===`);

        // OpenAI specific options - use effectiveSize which has already been normalized
        // to a valid GPT size to guard against BFL-specific sizes being passed here
        const openAiSize = effectiveSize && effectiveSize !== '1024x768' ? effectiveSize : undefined;

        // Handle different image sources
        let imageUrl: string | undefined;
        if (fileImage?.filePath) {
          Logger.globalInstance.debug(`[DEBUG] Processing OpenAI with input image from ${imageSource}`);
          if (imageSource === 'workbench' || imageSource === 'notebook_attachment') {
            // fabFile-backed inputs (workbench upload or notebook attachment) need signed URLs
            imageUrl = await this.fabFileStorage.getSignedUrl(fileImage.filePath);
            Logger.globalInstance.debug(`[DEBUG] ✅ Got signed URL for fabFile image (${imageSource})`);
          } else {
            // Message history images are stored as S3 keys (filenames), not full URLs
            // Need to get a signed URL to access them from the generated images storage
            imageUrl = await this.storage.getSignedUrl(fileImage.filePath);
            Logger.globalInstance.debug(`[DEBUG] ✅ Got signed URL for message history image`);
          }
        } else {
          Logger.globalInstance.debug(
            `[DEBUG] ✅ Processing OpenAI for pure text-to-image generation (no input image)`
          );
        }

        // Always fabFile-backed (resolveReferenceImages only yields fabFiles), so they sign
        // against fabFileStorage unconditionally - unlike the primary, which may be a
        // generated image living in `this.storage`.
        const referenceImageUrls = await Promise.all(
          referenceImages.map(reference => this.fabFileStorage.getSignedUrl(reference.filePath as string))
        );

        // Style anchors with no source image is the main use case (anchors + a prompt, no
        // subject to edit). generate() only reaches the multi-image edit endpoint when
        // `imagePrompt` is set, so the first anchor becomes the primary and the rest trail
        // it - to OpenAI that is the same flat `image[]` array either way, since generation
        // sends no mask and nothing else binds to element 0.
        if (!imageUrl && referenceImageUrls.length) {
          imageUrl = referenceImageUrls.shift();
        }

        // Prepare OpenAI parameters with proper filtering for GPT-Image-1
        const openaiParams: Parameters<OpenAIImageService['generate']>[1] = {
          model,
          n,
          size: openAiSize as (typeof OPENAI_IMAGE_SIZES)[number] | undefined,
          user: userId,
        };

        // Filter parameters based on model type
        if (isGPTImageModel(model)) {
          // GPT-Image models don't support 'style' or 'response_format' parameters.
          // Same mapping estimateCredits billed against, so the render matches the charge -
          // including the omitted case, which resolveBilledImageQuality pins rather than dropping.
          // The truthiness guard is kept for the unrecognized-value case only.
          const mappedQuality = resolveBilledImageQuality(model, quality);
          if (mappedQuality) {
            openaiParams.quality = mappedQuality;
          }
          // Alpha controls: gpt-image is the only family that accepts them, and
          // `background: 'transparent'` is what produces a real cutout PNG.
          if (background) {
            openaiParams.background = background;
          }
          if (output_format) {
            openaiParams.output_format = output_format;
          }
        } else {
          // Other OpenAI models support these parameters
          openaiParams.quality = quality;
          openaiParams.style = style;
          openaiParams.response_format = 'url';
        }

        openaiParams.imagePrompt = imageUrl;
        if (referenceImageUrls.length) {
          openaiParams.referenceImages = referenceImageUrls;
        }
        // `imageUrl` and `referenceImageUrls` above are always `getSignedUrl` results, never a
        // caller- or provider-supplied string.
        openaiParams.trustConfiguredStorageOrigin = true;

        Logger.globalInstance.debug(`[DEBUG] OpenAI API call parameters:`, {
          model,
          hasImagePrompt: !!imageUrl,
          referenceImageCount: referenceImageUrls.length,
          generationType: imageUrl ? 'image variation' : 'text-to-image',
          size: openaiParams.size,
          quality: openaiParams.quality,
          style: openaiParams.style,
          background: openaiParams.background,
          output_format: openaiParams.output_format,
          n: openaiParams.n,
        });

        images = await (service as OpenAIImageService).generate(truncatedPrompt, openaiParams);
      }

      const userAbility = this.abilityGetter(user);

      await this.logEvent(
        // as unknown: payload lacks the event type's required metadata and sends modelId, not model; typing it would change analytics
        {
          userId,
          type: LLMEvents.QUEUE_HANDLER_IMAGE_GENERATE,
          metadata: { questId: quest.id, modelId: model },
        } as unknown as LLMEventPayload,
        { ability: userAbility }
      );

      // download images and store to s3
      this.addStatusToQuest(quest, 'Tucking your image into storage...', userId);
      await clientMessageSender.sendToClient(userId, wsEndpoint, {
        action: 'streamed_chat_completion',
        quest: parseQuestToStreamPayload(quest),
        statusMessage: 'Tucking your image into storage...',
      });

      const storedImages = await Promise.all(
        images.map(async (image, index) => {
          Logger.globalInstance.debug('[DEBUG] Processing image for storage:', {
            imageUrl: image,
            index,
            questId,
            model,
          });

          const buffer = await downloadImageAsBuffer(image);
          const fileType = await fileTypeFromBuffer(buffer);
          const filename = `${crypto.randomUUID()}.${fileType?.ext ?? 'png'}`;

          await moderateImageOrThrow({
            service: this.imageModerationService,
            // `?? true`: fail toward moderation-ON. getSettingsValue already returns true when
            // the row is absent (default ON); the fallback guards a future refactor that could
            // return undefined - for a legal-safety control the safe last resort is enabled.
            enabled: getSettingsValue('ImageModerationEnabled', settings) ?? true,
            incidents: this.db.imageModerationIncidents,
            buffer,
            mimeType: `image/${fileType?.ext ?? 'png'}`,
            incidentMeta: {
              userId,
              sessionId: quest.sessionId,
              questId,
              provider: modelInfo.backend,
              model,
              surface: 'generation',
            },
            logger,
          });

          Logger.globalInstance.debug('[DEBUG] Uploading image to storage:', {
            filename,
            fileType: fileType?.ext,
            questId,
            model,
          });

          const path = await this.storage.upload(buffer, filename, {});

          Logger.globalInstance.debug('[DEBUG] Image uploaded successfully:', {
            path,
            filename,
            questId,
            model,
          });

          return { path, buffer, contentType: fileType?.mime ?? 'image/png' };
        })
      );
      const imagePaths = storedImages.map(stored => stored.path);

      this.addStatusToQuest(quest, 'Adding to the notebook...', userId);
      await clientMessageSender.sendToClient(userId, wsEndpoint, {
        action: 'streamed_chat_completion',
        quest: parseQuestToStreamPayload(quest),
        statusMessage: 'Adding to the notebook...',
      });

      const endTime = Date.now();
      const totalResponseTime = endTime - startTime;

      Logger.globalInstance.debug(`[DEBUG] Updating quest with final results...`);
      quest.reply = '';
      quest.replies = [];
      quest.images = imagePaths;
      quest.status = 'done';

      // Update promptMeta with performance data
      if (quest.promptMeta) {
        quest.promptMeta.performance = {
          ...quest.promptMeta.performance,
          totalResponseTime,
          modelInferenceTime: totalResponseTime, // For images, inference is the main time component
        };
        // Update context information
        if (quest.promptMeta.context) {
          quest.promptMeta.context.totalMessageCount = 1;
        }
        // Add generated image references
        quest.promptMeta.generatedImageReferences = imagePaths;
      }

      // Add final status
      this.addStatusToQuest(quest, 'Image generation completed', userId);

      Logger.globalInstance.debug(`[DEBUG] Quest before update:`, {
        id: quest.id,
        status: quest.status,
        hasImages: !!quest.images?.length,
        imageCount: quest.images?.length,
        imageUrls: quest.images?.map(url => url.substring(0, 100) + '...'),
        totalResponseTime,
      });

      // Per-image prices are exact, so the final debit is the unbiased draw on usageCostUsd
      // (may be 0), replacing the rounded-up hold.
      const settlement = creditHold ? { credits: usdToCreditsStochastic(usageCostUsd) } : undefined;
      if (settlement) quest.creditsUsed = settlement.credits;

      await this.db.quests.update({
        id: quest.id,
        reply: quest.reply,
        replies: quest.replies,
        images: quest.images,
        status: quest.status,
        promptMeta: quest.promptMeta,
        creditsUsed: quest.creditsUsed,
      });

      await recordGeneratedImages(this.db.sessions, sessionId, imagePaths.length, logger);

      if (this.invokeSessionAutoNaming) {
        await this.invokeSessionAutoNaming(sessionId, userId);
      }

      this.maybeSummarizeAfterImage(sessionId, userId, logger).catch(err =>
        logger.error('Error in fire-and-forget image-gen summarize check:', err)
      );

      // Verify the update by fetching the quest
      const verificationQuest = await this.db.quests.findById(quest.id);
      Logger.globalInstance.debug(`[DEBUG] ✅ Quest updated and verified:`, {
        id: quest.id,
        status: quest.status,
        hasImages: !!quest.images?.length,
        imageCount: quest.images?.length,
        verificationStatus: verificationQuest?.status,
        verificationHasImages: !!verificationQuest?.images?.length,
        verificationImageCount: verificationQuest?.images?.length,
      });

      // Remove prompt loading message on the client
      await clientMessageSender.sendToClient(userId, wsEndpoint, {
        action: 'streamed_chat_completion',
        quest: parseQuestToStreamPayload(quest),
        statusMessage: null,
      });

      // Settle the hold after successful generation: keep the draw, refund the rest. A zero draw writes no
      // ledger row; the usage event still lands.
      if (settlement && creditHold) {
        // Charges never exceed the hold: any provider cost above the estimate is absorbed.
        const creditsCharged = await this.creditHolds.settle(
          creditHold,
          settlement.credits,
          { type: 'image_generation_usage', sessionId, questId, model, apiKeyId, ...(run && { run }) },
          { featureLabel: IMAGE_GENERATION_FEATURE_LABEL, logger }
        );
        creditHold = undefined;

        // Dual-write usage event: analytics only, never billing. Awaited because a write still in
        // flight when the Lambda handler returns can be frozen and never land; the catch keeps it
        // from failing the request.
        await this.db.usageEvents
          ?.record({
            requestId: questId,
            userId,
            ownerId: organization ? organization.id : user.id,
            ownerType: organization ? CreditHolderType.Organization : CreditHolderType.User,
            sessionId,
            feature: 'image_generation',
            ...(imageProviderUsage && { imageProviderUsage }),
            provider: modelInfo.backend,
            model,
            // Prompt tokens actually sent to the model, as reported by truncateImagePrompt. Image
            // models bill per-image (costUsd/units), so this is analytics-only completeness, not
            // billing.
            inputTokens: sentPromptTokens,
            outputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            units: billedN,
            costUsd: usageCostUsd,
            creditsCharged,
            status: 'ok',
            latencyMs: Date.now() - startTime,
          })
          .catch(err => logger.warn('Failed to record usage event', err));
      }

      // The validated generation parameters, so a later take can reload them. No URLs or file ids: inputs are lineage.
      const request = {
        model,
        prompt,
        n,
        ...(size && { size }),
        ...(quality && { quality }),
        ...(style && { style }),
        ...(width !== undefined && { width }),
        ...(height !== undefined && { height }),
        ...(aspect_ratio && { aspect_ratio }),
        ...(seed != null && { seed }),
        ...(safety_tolerance !== undefined && { safety_tolerance }),
        prompt_upsampling,
        ...(output_format && !bflPicksOutputFormat(model) && { output_format }),
        ...(background && { background }),
      };
      const derivedFrom = lineageOf(imageSource, fileImage, referenceImages);

      // Last, so a run that fails anywhere above (a later image blocked by moderation, billing) leaves no file.
      await Promise.all(
        storedImages.map(({ buffer, contentType, path }, index) =>
          saveGeneratedImage(
            this.saveGeneratedAsset,
            {
              userId,
              bytes: buffer,
              contentType,
              generation: {
                generator: 'image',
                provider: modelInfo.backend,
                modelId: model,
                ...(generationId && { jobId: `${generationId}-${index}` }),
                prompt,
                request,
              },
              ...(derivedFrom.length > 0 && { derivedFrom }),
              sessionId,
              questId,
              generatedOutputKey: path,
            },
            logger
          )
        )
      );
    } catch (error) {
      // Expected failures (content policy, provider timeout, unusable input) log at warn, out of the Slack alerts.
      logImageGenerationFailure(logger, 'Error processing image generation:', error);
      this.addStatusToQuest(quest, `Error: ${(error as Error).message}`, userId);
      quest.reply = (error as Error).message;
      quest.type = 'error';
      quest.status = 'done';
      // Tag genuine out-of-credits failures so the client renders the "Add Credits" CTA.
      quest.errorCode = getQuestErrorCode(error);
      // Targeted partial update: only persist the error fields. A full-object update would
      // re-send a poisoned numeric field (e.g. a non-finite creditsUsed) and throw a CastError,
      // swallowing the error and leaving the quest stuck forever. This guarantees the error surfaces.
      await this.db.quests.update({
        id: quest.id,
        prompt: quest.prompt,
        reply: quest.reply,
        type: quest.type,
        status: quest.status,
        errorCode: quest.errorCode,
        promptMeta: quest.promptMeta,
      });
      await clientMessageSender.sendToClient(userId, wsEndpoint, {
        action: 'streamed_chat_completion',
        quest: parseQuestToStreamPayload(quest),
        statusMessage: null,
      });
    } finally {
      // Always stop the heartbeat, on success, error, or an early return (e.g. Gemini
      // clarification). The terminal write above owns the final status.
      stopHeartbeat?.();
      if (creditHold && !holdReused)
        await this.creditHolds.release(creditHold, { featureLabel: IMAGE_GENERATION_FEATURE_LABEL, logger });
    }
  }
}
