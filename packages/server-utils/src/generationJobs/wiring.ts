import { assertMediaModelAdmission } from '../billing/assertMediaModelAdmission';
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Resource } from 'sst';
import { apiKeyService } from '@bike4mind/auth';
import {
  ApiKeyType,
  hasStorageUsage,
  isImageServeable,
  isPlaceholderApiKey,
  isStorageLimitError,
  type IGenerationJobDocument,
  type IGenerationJobUpdatedAction,
  type ImageProviderId,
  type MusicProviderId,
  type VideoProviderId,
  DEFAULT_STUDIO_RENDER_PRICING,
  StudioRenderStatusSchema,
  studioRenderStatusKey,
  type StudioRenderStatus,
} from '@bike4mind/common';
import {
  adminSettingsRepository,
  apiKeyRepository,
  Connection,
  creditTransactionRepository,
  fabFileRepository,
  generationJobRepository,
  organizationRepository,
  questRepository,
  sessionRepository,
  spendFreezeRepository,
  studioCompositionRepository,
  usageEventRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { newAccountSpendCapAdaptersWithAlert } from '../billing/newAccountSpendCapWithAlert';
import { recordInsufficientCredits } from '../billing/userLimitEvents';
import { claimPaidCallRunBudget, releaseRunBudgetClaim } from '../billing/runBudgetClaim';
import { discardJobInputFiles } from './discardJobInputFiles';
import { Logger } from '@bike4mind/observability';
import { modelDiscoveryService } from '@bike4mind/services';
import {
  GenerationJobEngine,
  announceGroupCompletion,
  studioCompletionSubscriber,
  type RunBudgetAdapters,
} from '@bike4mind/services/generationJobs';
import { StudioEvents } from '../utils/eventBus';
import { aiAccessDeniedMessage } from '@bike4mind/services/userService/accountState';
import { createSoundEffectJobHandler, createSpeechJobHandler } from '@bike4mind/services/audioJobs';
import { getSoundEffectJobDeps, getSpeechJobDeps } from './audioJobWiring';
import { createMusicJobHandler, type CreateMusicJobDeps, type MusicJobDeps } from '@bike4mind/services/musicJobs';
import { createImageJobHandler, type CreateImageJobsDeps, type ImageJobDeps } from '@bike4mind/services/imageJobs';
import {
  createSceneJobHandler,
  SceneInputError,
  type CreateSceneCompositionJobDeps,
  type SceneJobDeps,
} from '@bike4mind/services/sceneJobs';
import { createRenderJobHandler, type CreateRenderJobsDeps, type RenderJobDeps } from '@bike4mind/services/renderJobs';
import { moderateImageOrThrow } from '@bike4mind/services/llm/imageModerationGate';
import {
  callerOwnsGeneratedImage,
  createVideoJobHandler,
  type CreateVideoJobDeps,
  type VideoJobDeps,
} from '@bike4mind/services/videoJobs';
import {
  checkStorageLimit,
  ClientMessageSender,
  getSettingsByNames,
  getSettingsMap,
  getSettingsValue,
} from '@bike4mind/utils';
import { ImageModerationBlockedError, RekognitionImageModerationService } from '@bike4mind/utils/imageModeration';
import {
  BflImageProvider,
  createImageProviderRegistry,
  GeminiImageProvider,
  OpenAIImageProvider,
  XaiImageProvider,
  LocalImageProvider,
  TestImageProvider,
  type ImageProvider,
} from '@bike4mind/utils/imageProviders';
import {
  createMusicProviderRegistry,
  ElevenLabsMusicProvider,
  LyriaMusicProvider,
  TestMusicProvider,
  type MusicProvider,
} from '@bike4mind/utils/musicProviders';
import {
  BflVideoProvider,
  createVideoProviderRegistry,
  GeminiOmniVideoProvider,
  TestVideoProvider,
  VeoVideoProvider,
  XaiVideoProvider,
  type VideoProvider,
} from '@bike4mind/utils/videoProviders';
import { isValidObjectId } from '../utils/objectId';
import { getSourceQueueUrl } from '../utils/dlqRegistry';
import { sendToQueue } from '../utils/sqs';
import { saveGeneratedAssetToFiles } from '../utils/saveGeneratedAssetToFiles';
import { deliverJobToSlack, imageGroupSlackSubscriber } from './slackJobDelivery';
import { imageGroupPushSubscriber } from './imageGroupPush';
import { appPathDeepLink, appRootDeepLink, publishPushNotification } from '../utils/pushNotifications';
import { createSlackJobDeliveryDeps } from './slackJobDeliveryDeps';
import { getFilesStorage, getGeneratedImageStorage } from '../utils/storage/index';
import { imageModerationIncidents } from '../moderation/imageModerationIncidents';
import { createFfmpegRunner } from './ffmpegRunner';
import { usageKeySourceFields } from './providerKeySource';
import { settleFeatureOperationFromJob } from '../analytics/featureOperations';

// Must outlive the worker timeout (5 min, infra/queues.ts generationJobQueue) so two workers never overlap on
// one job, and stay under the queue visibility timeout (6 min).
const LEASE_MS = 5 * 60_000 + 30_000;

const logger = new Logger({ metadata: { component: 'generationJobs' } });

/**
 * Maps the raw value of a provider key to one a provider call may use. getEffectiveLLMApiKeys answers an
 * expired per-user key with the expired-key sentinel (a truthy string, so it would otherwise reach the
 * provider as a bearer token); a missing or empty key is null or ''. A placeholder (your-api-key,
 * REPLACE_ME, ...) is no key either, as in modelDiscoveryService/credentials.ts: otherwise a
 * half-configured stage lists the model, holds credits and only fails after the submit retries.
 */
export const usableApiKey = (raw: string | null | undefined): string | null => {
  if (!raw || raw === modelDiscoveryService.EXPIRED_KEY_SENTINEL || isPlaceholderApiKey(raw)) return null;
  return raw;
};

/** Each provider adapter adds its case here; the exhaustive switch makes the compiler demand it. */
export const selectProviderKey = (
  providerId: VideoProviderId,
  keys: Awaited<ReturnType<typeof apiKeyService.getEffectiveLLMApiKeys>>
): string | null | undefined => {
  switch (providerId) {
    case 'test':
      return 'test-key';
    case 'gemini-omni':
    case 'veo':
      return keys.gemini;
    // The same key as xAI chat (user key, admin setting, then XAI_API_KEY).
    case 'xai':
      return keys.xai;
    case 'bfl':
      return keys.bfl;
    default: {
      const unhandled: never = providerId;
      throw new Error(`no API key mapping for video provider '${String(unhandled)}'`);
    }
  }
};

type MusicProviderKeys = Awaited<ReturnType<typeof apiKeyService.getEffectiveLLMApiKeys>> & {
  elevenlabs?: string | null;
};

/** As selectProviderKey, for the music providers. */
export const selectMusicProviderKey = (
  providerId: MusicProviderId,
  keys: MusicProviderKeys
): string | null | undefined => {
  switch (providerId) {
    case 'test':
      return 'test-key';
    case 'gemini-lyria':
      return keys.gemini;
    case 'elevenlabs':
      return keys.elevenlabs;
    default: {
      const unhandled: never = providerId;
      throw new Error(`no API key mapping for music provider '${String(unhandled)}'`);
    }
  }
};

/** As selectProviderKey, for the image providers. The same keys the chat image paths use. */
export const selectImageProviderKey = (
  providerId: ImageProviderId,
  keys: Awaited<ReturnType<typeof apiKeyService.getEffectiveLLMApiKeys>>
): string | null | undefined => {
  switch (providerId) {
    case 'openai':
      return keys.openai;
    case 'gemini':
      return keys.gemini;
    case 'bfl':
      return keys.bfl;
    case 'xai':
      return keys.xai;
    case 'test':
      return 'test-key';
    // The self-hosted server's base URL rides in the key slot, as on the chat path; null off self-host.
    case 'local':
      return keys.imageGen;
    default: {
      const unhandled: never = providerId;
      throw new Error(`no API key mapping for image provider '${String(unhandled)}'`);
    }
  }
};

export const toJobUpdate = (job: IGenerationJobDocument): IGenerationJobUpdatedAction => {
  const { output } = job.payload;
  return {
    action: 'generation_job_updated',
    job: {
      id: job.id,
      kind: job.kind,
      state: job.state,
      ...(job.progress !== undefined && { progress: job.progress }),
      ...(job.error && { error: { code: job.error.code, message: job.error.message } }),
      ...(output && {
        output: {
          ...(output.fileId && { fileId: output.fileId }),
          contentType: output.contentType,
          ...('durationSeconds' in output && { durationSeconds: output.durationSeconds }),
        },
      }),
    },
  };
};

// Gemini, xAI, Veo and BFL are registered everywhere; whether a caller can use one depends on a resolvable key
// (hasUsableKey in packages/server-utils/src/videoGenerations/listUsableVideoModels.ts).
export const buildProviders = (): VideoProvider[] => {
  const providers: VideoProvider[] = [
    new GeminiOmniVideoProvider(),
    new XaiVideoProvider(),
    new VeoVideoProvider(),
    new BflVideoProvider(),
  ];
  // Set only on non-production stages by infra (TEST_GENERATION_PROVIDER_ENVIRONMENT); never registered in production.
  if (process.env.ENABLE_TEST_VIDEO_PROVIDER === 'true') providers.push(new TestVideoProvider());
  return providers;
};

// Lyria and ElevenLabs are registered everywhere; a caller can use one only with a resolvable key.
export const buildMusicProviders = (): MusicProvider[] => {
  const providers: MusicProvider[] = [new LyriaMusicProvider(), new ElevenLabsMusicProvider()];
  // Set only on non-production stages by infra (TEST_GENERATION_PROVIDER_ENVIRONMENT); never registered in production.
  if (process.env.ENABLE_TEST_MUSIC_PROVIDER === 'true') providers.push(new TestMusicProvider());
  return providers;
};

// sst's Resource proxy throws on an unlinked key; without the Lambda only a masked edit fails.
const imageProcessorLambdaName = (): string | undefined => {
  try {
    return Resource.ImageProcessor.name;
  } catch {
    return undefined;
  }
};

// Only the adapters that exist; a model whose provider is not registered is refused at create.
export const buildImageProviders = (): ImageProvider[] => {
  const providers: ImageProvider[] = [
    new OpenAIImageProvider({ imageProcessorLambdaName }),
    new GeminiImageProvider(),
    new BflImageProvider(),
    new XaiImageProvider(),
    new LocalImageProvider(),
  ];
  if (process.env.ENABLE_TEST_IMAGE_PROVIDER === 'true') providers.push(new TestImageProvider());
  return providers;
};

// Direct links (worker, sweep cron) win; API Lambdas only carry the sourceQueueUrls Linkable. sst's Resource
// proxy throws on an unlinked key, hence the try.
const resolveGenerationJobQueueUrl = (): string => {
  try {
    const directUrl = (Resource as unknown as { generationJobQueue?: { url?: string } }).generationJobQueue?.url;
    if (directUrl) return directUrl;
  } catch {
    // Not linked directly in this Lambda; fall through to the registry.
  }
  return getSourceQueueUrl('generationJobQueue');
};

// The engine skips a delivery that arrives early, so delaySeconds must reach SQS unchanged.
export const enqueueGenerationJob = async (jobId: string, delaySeconds: number): Promise<void> => {
  if (process.env.BYPASS_QUEUE === 'true') {
    // Local dev without SQS: run the step in-process after the delay.
    setTimeout(() => {
      getGenerationJobEngine()
        .step(jobId)
        .catch(error => logger.error('inline generation job step failed', { jobId, error }));
    }, delaySeconds * 1000);
    return;
  }
  await sendToQueue(resolveGenerationJobQueueUrl(), { jobId }, delaySeconds);
};

const effectiveKeys = (userId: string) =>
  apiKeyService.getEffectiveLLMApiKeys(userId, {
    db: { adminSettings: adminSettingsRepository, apiKeys: apiKeyRepository },
    getSettingsByNames,
  });

const resolveApiKey: VideoJobDeps['resolveApiKey'] = async (providerId, userId) =>
  usableApiKey(selectProviderKey(providerId, await effectiveKeys(userId)));

// getEffectiveLLMApiKeys carries no ElevenLabs key: it resolves like the TTS and music chat tools (user key, then
// the admin demo key), and is read only for an ElevenLabs job.
const musicProviderKeys = async (providerId: MusicProviderId, userId: string): Promise<MusicProviderKeys> => {
  const keys = await effectiveKeys(userId);
  if (providerId !== 'elevenlabs') return keys;
  const elevenlabs = await apiKeyService.getEffectiveApiKey(
    userId,
    { type: ApiKeyType.elevenlabs, nullIfMissing: true },
    { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository } }
  );
  return { ...keys, elevenlabs };
};

const resolveMusicApiKey: MusicJobDeps['resolveApiKey'] = async (providerId, userId) =>
  usableApiKey(selectMusicProviderKey(providerId, await musicProviderKeys(providerId, userId)));

const resolveImageApiKey: ImageJobDeps['resolveApiKey'] = async (providerId, userId) =>
  usableApiKey(selectImageProviderKey(providerId, await effectiveKeys(userId)));

// Owner-only on purpose for both kinds: the image becomes provider input, and a shared image is not the
// requester's to send out.
export const loadInputImage: VideoJobDeps['loadInputImage'] = async (userId, ref) =>
  ref.kind === 'file' ? loadInputFabFile(userId, ref.id) : loadInputGeneratedImage(userId, ref.key);

// referenceImageState (@bike4mind/common studioComposition/productReferences.ts) mirrors this gate; keep them in sync.
const loadInputFabFile = async (userId: string, fileId: string) => {
  // The id is caller-supplied; a malformed one would throw a CastError from the query instead of reading as missing.
  if (!isValidObjectId(fileId)) return null;
  const fabFile = await fabFileRepository.findByIdAndUserId(fileId, userId);
  if (!fabFile || fabFile.deletedAt) return null;
  const mimeType = fabFile.mimeType?.split(';')[0].trim().toLowerCase();
  if (!fabFile.filePath || !mimeType?.startsWith('image/')) return null;
  // Same upload moderation gate as every other FabFile read: a pending or blocked image is not sent to a provider.
  if (!isImageServeable(fabFile)) return null;
  const bytes = await getFilesStorage().download(fabFile.filePath);
  return { bytes, mimeType };
};

// Keyed by the extensions GENERATED_IMAGE_KEY_RE admits; callerOwnsGeneratedImage refuses any other key first.
const GENERATED_IMAGE_MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

// Same ownership rule as edit_image (callerOwnsGeneratedImage), and like edit_image no moderation gate
// here: this trusts that whatever wrote the key into quest.images moderated it (image_generation and
// edit_image do, before upload).
const loadInputGeneratedImage = async (userId: string, key: string) => {
  const lookup = { userId, quests: questRepository, sessions: sessionRepository, logger };
  if (!(await callerOwnsGeneratedImage(key, lookup))) return null;
  const mimeType = GENERATED_IMAGE_MIME_TYPES[key.slice(key.lastIndexOf('.') + 1)];
  if (!mimeType) return null;
  const bytes = await getGeneratedImageStorage().download(key);
  return { bytes, mimeType };
};

export const saveToFiles: MusicJobDeps['saveToFiles'] = async params => {
  if (!params.questId) return saveGeneratedAssetToFiles(params, logger);
  // Linked through the quest's notebook like every in-chat asset: the link scopes the grants that notebook mints and
  // lets the generated-copy fork guard tell the owning notebook apart. A notebook delete keeps the file.
  const sessionId = (await questRepository.findById(params.questId))?.sessionId;
  return saveGeneratedAssetToFiles({ ...params, ...(sessionId && { sessionId }) }, logger);
};

// Owner-only, like loadInputFabFile: a Scene re-publishes its inputs' bytes in a new file of the requester's.
export const loadSceneInputFile: SceneJobDeps['loadInputFile'] = async (userId, fileId) => {
  if (!isValidObjectId(fileId)) return null;
  const fabFile = await fabFileRepository.findByIdAndUserId(fileId, userId);
  if (!fabFile || fabFile.deletedAt || !fabFile.filePath || !fabFile.mimeType) return null;
  // The upload moderation gate every FabFile read goes through: a pending or blocked file is not used.
  if (!isImageServeable(fabFile)) return null;
  // The input cap sums these sizes; a row without one would turn the sum into NaN and skip the cap.
  if (!Number.isFinite(fabFile.fileSize) || fabFile.fileSize < 0) return null;
  return { s3Key: fabFile.filePath, mimeType: fabFile.mimeType, bytes: fabFile.fileSize };
};

// Streamed to disk rather than buffered: the inputs together can reach SCENE_MAX_INPUT_BYTES.
export const downloadSceneInputFile: SceneJobDeps['downloadInputFile'] = async ({
  s3Key,
  destinationPath,
  maxBytes,
  signal,
}) => {
  const body = await getFilesStorage().getContent(s3Key);
  if (!(body instanceof Readable)) throw new Error(`unexpected S3 body type for ${s3Key}`);
  // The recorded size is metadata; cap what is actually written so /tmp cannot be filled whatever the row says.
  let written = 0;
  const capBytes = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.byteLength;
      if (written > maxBytes) {
        callback(new SceneInputError('The input files total more than the size limit', 'unsupported_input'));
        return;
      }
      callback(null, chunk);
    },
  });
  await pipeline(body, capBytes, createWriteStream(destinationPath), { signal });
  return { bytes: written };
};

export const saveToGeneratedBucket: VideoJobDeps['saveToGeneratedBucket'] = async ({
  key,
  bytes,
  contentType,
  signal,
}) => {
  await getGeneratedImageStorage().upload(bytes, key, { ContentType: contentType }, signal);
  return { s3Key: key };
};

// Both are read once per job on a long-lived queue host, and decide whether the job debits, so
// they bypass the process cache (names lists must stay complete under skipCache).
const getSettings: VideoJobDeps['getSettings'] = async () => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['enforceCredits', 'videoGeneration'], skipCache: true }
  );
  return {
    enforceCredits: Boolean(getSettingsValue('enforceCredits', settings)),
    videoGeneration: getSettingsValue('videoGeneration', settings),
  };
};

const getMusicSettings: MusicJobDeps['getSettings'] = async () => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['enforceCredits', 'musicGeneration'], skipCache: true }
  );
  return {
    enforceCredits: Boolean(getSettingsValue('enforceCredits', settings)),
    musicGeneration: getSettingsValue('musicGeneration', settings),
  };
};

const getImageSettings: ImageJobDeps['getSettings'] = async () => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['enforceCredits'], skipCache: true }
  );
  return { enforceCredits: Boolean(getSettingsValue('enforceCredits', settings)) };
};

// The same gate, settings and incident store as the chat image paths; a confirmed block becomes a verdict and
// anything else (the scan could not run) propagates so the image is not kept.
export const moderateImage: ImageJobDeps['moderate'] = async ({ job, bytes, mimeType }) => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['ImageModerationEnabled'], skipCache: true }
  );
  try {
    await moderateImageOrThrow({
      service: new RekognitionImageModerationService(logger),
      enabled: getSettingsValue('ImageModerationEnabled', settings) ?? true,
      incidents: imageModerationIncidents,
      buffer: bytes,
      mimeType,
      incidentMeta: {
        userId: job.requestedBy,
        ...(job.questId !== undefined && { questId: job.questId }),
        provider: job.payload.providerId,
        model: job.payload.request.model,
        surface: job.payload.request.mode === 'edit' ? 'edit' : 'generation',
      },
      logger,
    });
    return { blocked: false };
  } catch (error) {
    if (error instanceof ImageModerationBlockedError) return { blocked: true, reason: error.message };
    throw error;
  }
};

// The same per-user quota createFabFile enforces on the save (saveGeneratedAsset passes no organization).
export const checkStorageFor: CreateMusicJobDeps['checkStorageFor'] = async (userId, bytes) => {
  const user = await userRepository.findById(userId);
  if (!user) throw new Error(`user ${userId} not found`);
  try {
    await checkStorageLimit(user, bytes);
    return undefined;
  } catch (error) {
    // checkStorageLimit on the user's own quota always carries the byte counts.
    if (isStorageLimitError(error) && hasStorageUsage(error.info)) return error.info;
    throw error;
  }
};

const recordMusicUsage: MusicJobDeps['recordUsage'] = async ({
  job,
  creditsCharged,
  costUsd,
  durationSeconds,
  status,
}) => {
  try {
    await usageEventRepository.record({
      requestId: job.questId ?? job.id,
      userId: job.requestedBy,
      ownerId: job.ownerId,
      ownerType: job.ownerType,
      ...(job.payload.sessionId !== undefined && { sessionId: job.payload.sessionId }),
      feature: 'music_generation',
      provider: job.payload.providerId,
      model: job.payload.request.model,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      units: durationSeconds,
      costUsd,
      creditsCharged,
      status,
      ...(await usageKeySourceFields(job.payload.providerId, job.requestedBy)),
      latencyMs: Date.now() - (job.createdAt?.getTime() ?? Date.now()),
    });
  } catch (error) {
    // Analytics only, never billing: a lost row must not fail the job.
    logger.warn('failed to record music usage event', { jobId: job.id, error });
  }
};

const recordUsage: VideoJobDeps['recordUsage'] = async ({ job, creditsCharged, costUsd, durationSeconds, status }) => {
  try {
    await usageEventRepository.record({
      requestId: job.questId ?? job.id,
      userId: job.requestedBy,
      ownerId: job.ownerId,
      ownerType: job.ownerType,
      feature: 'video_generation',
      provider: job.payload.providerId,
      model: job.payload.request.model,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      units: durationSeconds,
      costUsd,
      creditsCharged,
      status,
      latencyMs: Date.now() - (job.createdAt?.getTime() ?? Date.now()),
    });
  } catch (error) {
    // Analytics only, never billing: a lost row must not fail the job.
    logger.warn('failed to record video usage event', { jobId: job.id, error });
  }
};

export const recordImageUsage: ImageJobDeps['recordUsage'] = async ({ job, creditsCharged, costUsd, status }) => {
  try {
    await usageEventRepository.record({
      requestId: job.questId ?? job.id,
      userId: job.requestedBy,
      ownerId: job.ownerId,
      ownerType: job.ownerType,
      feature: job.payload.request.mode === 'edit' ? 'image_edit' : 'image_generation',
      provider: job.payload.providerId,
      model: job.payload.request.model,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      units: 1,
      costUsd,
      creditsCharged,
      status,
      latencyMs: Date.now() - (job.createdAt?.getTime() ?? Date.now()),
    });
  } catch (error) {
    // Analytics only, never billing: a lost row must not fail the job.
    logger.warn('failed to record image usage event', { jobId: job.id, error });
  }
};

const notify = async (job: IGenerationJobDocument): Promise<void> => {
  const sender = new ClientMessageSender({ connections: Connection }, logger);
  // Independent channels: a websocket failure must not swallow the Slack post, nor the reverse.
  const results = await Promise.allSettled([
    sender.sendToClient(job.requestedBy, Resource.websocket.managementEndpoint, toJobUpdate(job)),
    deliverJobToSlack(job, createSlackJobDeliveryDeps(logger)),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
};

// The one group completion decision, with each channel a subscriber: "make N" announces once per batch on every
// channel. The Studio event fans out through EventBridge to the web toast.
const announceCompletion = async (job: IGenerationJobDocument): Promise<void> => {
  await announceGroupCompletion(job, {
    repository: generationJobRepository,
    subscribers: [
      studioCompletionSubscriber(async event => {
        await StudioEvents.JobCompleted.publish(event);
      }),
      imageGroupPushSubscriber({
        connections: Connection,
        appPathDeepLink,
        appRootDeepLink,
        publish: event => publishPushNotification(event, logger),
        logger,
      }),
      imageGroupSlackSubscriber(createSlackJobDeliveryDeps(logger)),
    ],
    now: () => new Date(),
    logger,
  });
};

// A job's share of its completion run's budget: claimed in the hold's transaction, released at settlement.
export const runBudget: RunBudgetAdapters = {
  claim: claimPaidCallRunBudget,
  release: releaseRunBudgetClaim,
  transact: work => withTransaction(() => work()),
};

let videoJobDeps: VideoJobDeps | undefined;
export const getVideoJobDeps = (): VideoJobDeps => {
  videoJobDeps ??= {
    repository: generationJobRepository,
    providers: createVideoProviderRegistry(buildProviders()),
    getSettings,
    resolveApiKey,
    loadInputImage,
    saveToFiles,
    saveToGeneratedBucket,
    credits: {
      users: userRepository,
      organizations: organizationRepository,
      creditTransactions: creditTransactionRepository,
      newAccountSpendCap: newAccountSpendCapAdaptersWithAlert,
      spendFreezes: spendFreezeRepository,
      onInsufficientCredits: recordInsufficientCredits,
    },
    runBudget,
    enqueue: enqueueGenerationJob,
    recordUsage,
    now: () => new Date(),
    logger,
  };
  return videoJobDeps;
};

export const getCreateVideoJobDeps = (): CreateVideoJobDeps => ({
  ...getVideoJobDeps(),
  assertModelAdmission: assertMediaModelAdmission,
  engine: getGenerationJobEngine(),
});

let musicJobDeps: MusicJobDeps | undefined;
export const getMusicJobDeps = (): MusicJobDeps => {
  musicJobDeps ??= {
    repository: generationJobRepository,
    providers: createMusicProviderRegistry(buildMusicProviders()),
    getSettings: getMusicSettings,
    resolveApiKey: resolveMusicApiKey,
    saveToFiles,
    saveToGeneratedBucket,
    credits: {
      users: userRepository,
      organizations: organizationRepository,
      creditTransactions: creditTransactionRepository,
      newAccountSpendCap: newAccountSpendCapAdaptersWithAlert,
      spendFreezes: spendFreezeRepository,
      onInsufficientCredits: recordInsufficientCredits,
    },
    runBudget,
    enqueue: enqueueGenerationJob,
    recordUsage: recordMusicUsage,
    now: () => new Date(),
    logger,
  };
  return musicJobDeps;
};

export const getCreateMusicJobDeps = (): CreateMusicJobDeps => ({
  ...getMusicJobDeps(),
  assertModelAdmission: assertMediaModelAdmission,
  engine: getGenerationJobEngine(),
  checkStorageFor,
});

let sceneJobDeps: SceneJobDeps | undefined;
export const getSceneJobDeps = (): SceneJobDeps => {
  sceneJobDeps ??= {
    repository: generationJobRepository,
    loadInputFile: loadSceneInputFile,
    downloadInputFile: downloadSceneInputFile,
    ffmpeg: createFfmpegRunner(),
    saveToFiles,
    saveToGeneratedBucket,
    credits: {
      users: userRepository,
      organizations: organizationRepository,
      creditTransactions: creditTransactionRepository,
      newAccountSpendCap: newAccountSpendCapAdaptersWithAlert,
      spendFreezes: spendFreezeRepository,
      onInsufficientCredits: recordInsufficientCredits,
    },
    enqueue: enqueueGenerationJob,
    now: () => new Date(),
    logger,
  };
  return sceneJobDeps;
};

export const getCreateSceneCompositionJobDeps = (): CreateSceneCompositionJobDeps => ({
  ...getSceneJobDeps(),
  engine: getGenerationJobEngine(),
  checkStorageFor,
});

const countNotebookImage = async (questId: string): Promise<void> => {
  const quest = await questRepository.findById(questId);
  if (quest?.sessionId) await sessionRepository.incrementImageCount(String(quest.sessionId), 1);
};

let imageJobDeps: ImageJobDeps | undefined;
export const getImageJobDeps = (): ImageJobDeps => {
  imageJobDeps ??= {
    repository: generationJobRepository,
    providers: createImageProviderRegistry(buildImageProviders()),
    getSettings: getImageSettings,
    resolveApiKey: resolveImageApiKey,
    loadInputFile: (userId, fileId) => loadInputFabFile(userId, fileId),
    moderate: moderateImage,
    saveToFiles,
    saveToGeneratedBucket,
    credits: {
      users: userRepository,
      organizations: organizationRepository,
      creditTransactions: creditTransactionRepository,
      newAccountSpendCap: newAccountSpendCapAdaptersWithAlert,
      spendFreezes: spendFreezeRepository,
      onInsufficientCredits: recordInsufficientCredits,
    },
    runBudget,
    enqueue: enqueueGenerationJob,
    recordUsage: recordImageUsage,
    countNotebookImage,
    discardInputFiles: (userId, fileIds) => discardJobInputFiles(userId, fileIds, logger),
    now: () => new Date(),
    logger,
  };
  return imageJobDeps;
};

export const getCreateImageJobsDeps = (): CreateImageJobsDeps => ({
  ...getImageJobDeps(),
  assertModelAdmission: assertMediaModelAdmission,
  engine: getGenerationJobEngine(),
  checkStorageFor,
});

// Linked on the generation-job worker and the web function; self-host maps it from RENDER_JOB_QUEUE.
const resolveRenderJobQueueUrl = (): string => {
  const url = (Resource as unknown as { renderJobQueue?: { url?: string } }).renderJobQueue?.url;
  if (!url) throw new Error('renderJobQueue is not linked here, so render jobs cannot be dispatched');
  return url;
};

const isMissingObjectError = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'NoSuchKey' || error.name === 'NotFound');

const readRenderStatus: RenderJobDeps['readRenderStatus'] = async jobId => {
  let raw: string;
  try {
    raw = await getGeneratedImageStorage().getContentAsString(studioRenderStatusKey(jobId));
  } catch (error) {
    if (isMissingObjectError(error)) return null;
    throw error;
  }
  const parsed = StudioRenderStatusSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    // A worker that writes a shape this engine cannot read is a deploy skew; fail the render rather than spin.
    logger.error('render_status_unreadable', { jobId, issues: parsed.error.issues });
    return { state: 'failed', message: 'The render worker reported an unreadable status', updatedAt: '' };
  }
  return parsed.data satisfies StudioRenderStatus;
};

const getRenderSettings: CreateRenderJobsDeps['getSettings'] = async () => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['enforceCredits', 'StudioRenderPricing'], skipCache: true }
  );
  return {
    enforceCredits: Boolean(getSettingsValue('enforceCredits', settings)),
    pricing: getSettingsValue('StudioRenderPricing', settings) ?? DEFAULT_STUDIO_RENDER_PRICING,
  };
};

let renderJobDeps: RenderJobDeps | undefined;
export const getRenderJobDeps = (): RenderJobDeps => {
  renderJobDeps ??= {
    repository: generationJobRepository,
    credits: {
      users: userRepository,
      organizations: organizationRepository,
      creditTransactions: creditTransactionRepository,
      newAccountSpendCap: newAccountSpendCapAdaptersWithAlert,
      spendFreezes: spendFreezeRepository,
      onInsufficientCredits: recordInsufficientCredits,
    },
    dispatchRender: async jobId => {
      await sendToQueue(resolveRenderJobQueueUrl(), { jobId });
    },
    readRenderStatus,
    fetchRenderedOutput: async s3Key => getGeneratedImageStorage().download(s3Key),
    saveToFiles,
    saveToGeneratedBucket,
    now: () => new Date(),
    logger,
  };
  return renderJobDeps;
};

export const getCreateRenderJobsDeps = (): CreateRenderJobsDeps => ({
  ...getRenderJobDeps(),
  enqueue: enqueueGenerationJob,
  engine: getGenerationJobEngine(),
  getSettings: getRenderSettings,
  // Self-host has no paid plans, so exports are not paid-plan gated there.
  planlessDeployment: process.env.B4M_SELF_HOST === 'true',
  findComposition: (id, userId) =>
    isValidObjectId(id) ? studioCompositionRepository.findOwned(id, userId) : Promise.resolve(null),
  findReadableFiles: async (fileIds, userId) => {
    if (fileIds.length === 0) return new Map();
    const files = await fabFileRepository.findAccessibleInIds(fileIds, { userId });
    return new Map(files.map(file => [file.id, file.mimeType]));
  },
  checkStorageFor,
});

let generationJobEngine: GenerationJobEngine | undefined;
export const getGenerationJobEngine = (): GenerationJobEngine => {
  generationJobEngine ??= new GenerationJobEngine({
    repository: generationJobRepository,
    handlers: [
      createVideoJobHandler(getVideoJobDeps()),
      createMusicJobHandler(getMusicJobDeps()),
      createImageJobHandler(getImageJobDeps()),
      createSpeechJobHandler(getSpeechJobDeps()),
      createSoundEffectJobHandler(getSoundEffectJobDeps()),
      createSceneJobHandler(getSceneJobDeps()),
      createRenderJobHandler(getRenderJobDeps()),
    ],
    enqueue: enqueueGenerationJob,
    notify,
    onTerminalHandled: async job => {
      await settleFeatureOperationFromJob(job, logger);
      await announceCompletion(job);
    },
    now: () => new Date(),
    logger,
    leaseMs: LEASE_MS,
    aiAccessDenial: async userId => {
      const user = await userRepository.findById(userId);
      return user ? aiAccessDeniedMessage(user) : 'User not found';
    },
  });
  return generationJobEngine;
};
