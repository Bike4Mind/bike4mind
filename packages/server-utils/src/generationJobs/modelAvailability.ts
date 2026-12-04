import {
  ApiKeyType,
  isPlaceholderApiKey,
  type ImageProviderId,
  type MusicProviderId,
  type VideoProviderId,
} from '@bike4mind/common';
import { Resource } from 'sst';
import * as apiKeyService from '@bike4mind/auth/apiKeyService';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { apiKeyRepository } from '@bike4mind/database/models/auth/ApiKeyModel';
import type { ImageJobDeps } from '@bike4mind/services/imageJobs';
import type { MusicJobDeps } from '@bike4mind/services/musicJobs';
import type { VideoJobDeps } from '@bike4mind/services/videoJobs';
import { getSettingsByNames, getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import {
  BflImageProvider,
  createImageProviderRegistry,
  GeminiImageProvider,
  LocalImageProvider,
  OpenAIImageProvider,
  TestImageProvider,
  XaiImageProvider,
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

// Provider registries, key resolution and settings reads that the job wiring (wiring.ts) shares with the model
// listing routes, which need nothing else and so stay off the job engine's import graph.

/**
 * Maps the raw value of a provider key to one a provider call may use. getEffectiveLLMApiKeys answers an
 * expired per-user key with the expired-key sentinel (a truthy string, so it would otherwise reach the
 * provider as a bearer token); a missing or empty key is null or ''. A placeholder (your-api-key,
 * REPLACE_ME, ...) is no key either, as in modelDiscoveryService/credentials.ts: otherwise a
 * half-configured stage lists the model, holds credits and only fails after the submit retries.
 */
export const usableApiKey = (raw: string | null | undefined): string | null => {
  if (!raw || raw === apiKeyService.EXPIRED_API_KEY || isPlaceholderApiKey(raw)) return null;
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

const effectiveKeys = (userId: string) =>
  apiKeyService.getEffectiveLLMApiKeys(userId, {
    db: { adminSettings: adminSettingsRepository, apiKeys: apiKeyRepository },
    getSettingsByNames,
  });

export const resolveVideoApiKey: VideoJobDeps['resolveApiKey'] = async (providerId, userId) =>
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

export const resolveMusicApiKey: MusicJobDeps['resolveApiKey'] = async (providerId, userId) =>
  usableApiKey(selectMusicProviderKey(providerId, await musicProviderKeys(providerId, userId)));

export const resolveImageApiKey: ImageJobDeps['resolveApiKey'] = async (providerId, userId) =>
  usableApiKey(selectImageProviderKey(providerId, await effectiveKeys(userId)));

// Both are read once per job on a long-lived queue host, and decide whether the job debits, so
// they bypass the process cache (names lists must stay complete under skipCache).
export const getVideoSettings: VideoJobDeps['getSettings'] = async () => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['enforceCredits', 'videoGeneration'], skipCache: true }
  );
  return {
    enforceCredits: Boolean(getSettingsValue('enforceCredits', settings)),
    videoGeneration: getSettingsValue('videoGeneration', settings),
  };
};

export const getMusicSettings: MusicJobDeps['getSettings'] = async () => {
  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['enforceCredits', 'musicGeneration'], skipCache: true }
  );
  return {
    enforceCredits: Boolean(getSettingsValue('enforceCredits', settings)),
    musicGeneration: getSettingsValue('musicGeneration', settings),
  };
};

type ModelAvailabilityDeps<D extends VideoJobDeps | MusicJobDeps> = Pick<
  D,
  'providers' | 'getSettings' | 'resolveApiKey'
>;

let videoModelAvailabilityDeps: ModelAvailabilityDeps<VideoJobDeps> | undefined;
/** What listUsableVideoModels reads: the same registry, settings and key resolution getVideoJobDeps carries. */
export const getVideoModelAvailabilityDeps = (): ModelAvailabilityDeps<VideoJobDeps> =>
  (videoModelAvailabilityDeps ??= {
    providers: createVideoProviderRegistry(buildProviders()),
    getSettings: getVideoSettings,
    resolveApiKey: resolveVideoApiKey,
  });

let musicModelAvailabilityDeps: ModelAvailabilityDeps<MusicJobDeps> | undefined;
/** As getVideoModelAvailabilityDeps, for listUsableMusicModels. */
export const getMusicModelAvailabilityDeps = (): ModelAvailabilityDeps<MusicJobDeps> =>
  (musicModelAvailabilityDeps ??= {
    providers: createMusicProviderRegistry(buildMusicProviders()),
    getSettings: getMusicSettings,
    resolveApiKey: resolveMusicApiKey,
  });

let imageModelAvailabilityDeps: Pick<ImageJobDeps, 'providers' | 'resolveApiKey'> | undefined;
/** As getVideoModelAvailabilityDeps, for listUsableImageModels. */
export const getImageModelAvailabilityDeps = (): Pick<ImageJobDeps, 'providers' | 'resolveApiKey'> =>
  (imageModelAvailabilityDeps ??= {
    providers: createImageProviderRegistry(buildImageProviders()),
    resolveApiKey: resolveImageApiKey,
  });
